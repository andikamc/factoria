import { FactoriaError } from '@factoria-js/core'
import type { Database, Row } from '@factoria-js/database'
import type { DatabaseResolver, DatabaseSessionStoreOptions, SessionRecord, SessionStore } from './contracts.ts'

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Every Nth write also deletes rows that expired long ago, so the table does not grow forever. */
const PURGE_EVERY = 100
/** Compare-and-set rounds of `update()` before giving up: each lost round means another save of the same id landed. */
const MAX_UPDATE_ATTEMPTS = 16
/** Backoff between rounds, "full jitter": a random wait in [0, min(cap, base · 2^retry)) ms, so losers spread out instead of colliding again. */
const BACKOFF_BASE_MS = 4
const BACKOFF_CAP_MS = 50
/** Total time one `update()` may spend (queries and waits) before it stops retrying with FCT_E090. */
const MAX_UPDATE_MS = 1500

const backoffMs = (retry: number): number => Math.random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** retry)

const unavailable = (action: string, cause: unknown): FactoriaError =>
  new FactoriaError('FCT_E090', `The session store failed to ${action}.`, { cause })

/** A stored row as a record. An unreadable row is a lost session (`undefined`), not an outage. */
function parseRecord(row: Row): SessionRecord | undefined {
  let data: unknown
  try {
    data = JSON.parse(String(row.data))
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  return { data: data as SessionRecord['data'], expiresAt: Number(row.expires_at) }
}

/**
 * A store that keeps sessions in this process's memory. For tests and single-process tools:
 * nothing survives a restart and nothing is shared between processes.
 * Records are kept as JSON text, so a value that cannot be serialized fails here as it would in the database.
 */
export function memorySessionStore(): SessionStore {
  const records = new Map<string, string>()
  return {
    read(id) {
      const raw = records.get(id)
      return Promise.resolve(raw === undefined ? undefined : (JSON.parse(raw) as SessionRecord))
    },
    write(id, record) {
      records.set(id, JSON.stringify(record))
      return Promise.resolve()
    },
    destroy(id) {
      records.delete(id)
      return Promise.resolve()
    },
    update(id, merge) {
      // Read, merge and write run in one synchronous step, so no other update of `id` can come between them.
      try {
        const raw = records.get(id)
        const next = merge(raw === undefined ? undefined : (JSON.parse(raw) as SessionRecord))
        if (next !== undefined) records.set(id, JSON.stringify(next))
        return Promise.resolve()
      } catch (error) {
        return Promise.reject(error)
      }
    },
  }
}

/**
 * A store in the `factoria_sessions(id, data, expires_at)` table, created on first use
 * (`create table if not exists`, so it also works with the table made by a migration).
 * `database` is a connection or a function that returns one (the plugin passes `container.make('db')`).
 */
export function databaseSessionStore(database: Database | DatabaseResolver, options: DatabaseSessionStoreOptions = {}): SessionStore {
  const table = options.table ?? 'factoria_sessions'
  if (!IDENTIFIER.test(table)) {
    throw new FactoriaError('FCT_E090', `Session table name "${table}" must be a plain identifier.`)
  }
  const connection = (): Database => (typeof database === 'function' ? database() : database)
  let ready: Promise<void> | undefined
  let writes = 0

  const ensureTable = (): Promise<void> => {
    ready ??= connection()
      .rawQuery(`create table if not exists ${table} (id varchar(64) primary key, data text not null, expires_at bigint not null)`)
      .then(
        () => undefined,
        (error: unknown) => {
          ready = undefined
          throw unavailable('create its table', error)
        },
      )
    return ready
  }

  return {
    async read(id) {
      await ensureTable()
      try {
        const row = await connection().from(table).where('id', id).first()
        return row === undefined ? undefined : parseRecord(row)
      } catch (error) {
        throw unavailable('read a session', error)
      }
    },
    async write(id, record) {
      await ensureTable()
      const values = { data: JSON.stringify(record.data), expires_at: record.expiresAt }
      try {
        const query = (): Promise<number> => connection().from(table).where('id', id).update(values)
        if ((await query()) === 0) {
          try {
            await connection().from(table).insert({ id, ...values })
          } catch {
            // Lost a race with another insert of the same id, or the engine reported 0 changed rows
            // for an identical update (MySQL): update again, and let that failure surface.
            await query()
          }
        }
        if (++writes % PURGE_EVERY === 0) await connection().from(table).where('expires_at', '<', Date.now()).delete()
      } catch (error) {
        throw unavailable('save a session', error)
      }
    },
    async destroy(id) {
      await ensureTable()
      try {
        await connection().from(table).where('id', id).delete()
      } catch (error) {
        throw unavailable('delete a session', error)
      }
    },
    /**
     * Optimistic compare-and-set on `expires_at`, so no schema change and no row lock. Each round reads the
     * row, merges, and updates only `where id = ? and expires_at = <the value read>`; 0 rows means another
     * save came between, so it reads and merges again. Every update moves `expires_at` forward by at least
     * 1 ms, so a lost race is always visible (and MySQL never reports 0 changed rows for an identical update).
     * `data` is not the compare column: text comparison is case-insensitive under MySQL's default
     * collation and not allowed on SQL Server `text` or Oracle CLOB.
     */
    async update(id, merge) {
      await ensureTable()
      let insertError: unknown
      const started = performance.now()
      for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          // Lost the last round: wait a random, growing delay so the racing saves stop colliding in lockstep.
          const wait = backoffMs(attempt - 1)
          if (performance.now() - started + wait > MAX_UPDATE_MS) break
          await new Promise((resolve) => setTimeout(resolve, wait))
        }
        let row: Row | undefined
        try {
          row = await connection().from(table).where('id', id).first()
        } catch (error) {
          throw unavailable('read a session', error)
        }
        if (row === undefined && insertError !== undefined) throw unavailable('save a session', insertError)
        const next = merge(row === undefined ? undefined : parseRecord(row))
        if (next === undefined) return
        try {
          if (row === undefined) {
            try {
              await connection().from(table).insert({ id, data: JSON.stringify(next.data), expires_at: next.expiresAt })
            } catch (error) {
              // Usually another insert of the same id won: read again. If the row is still missing, this was an outage.
              insertError = error
              continue
            }
          } else {
            const seen = Number(row.expires_at)
            const expiresAt = Number.isFinite(seen) && next.expiresAt <= seen ? seen + 1 : next.expiresAt
            const changed = await connection().from(table).where('id', id).where('expires_at', seen).update({ data: JSON.stringify(next.data), expires_at: expiresAt })
            if (changed === 0) continue
          }
          if (++writes % PURGE_EVERY === 0) await connection().from(table).where('expires_at', '<', Date.now()).delete()
          return
        } catch (error) {
          throw unavailable('save a session', error)
        }
      }
      throw new FactoriaError('FCT_E090', `The session store failed to save a session: still conflicting after ${MAX_UPDATE_ATTEMPTS} attempts or ${MAX_UPDATE_MS} ms.`)
    },
  }
}
