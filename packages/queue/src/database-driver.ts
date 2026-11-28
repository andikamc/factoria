import type { Actor } from '@factoria-js/core'
import type { Database, DbValue, Queryable, Row } from '@factoria-js/database/contracts'
import type { FailedJob, QueueDriver, QueueStats, QueueTransaction, ReservedJob } from './contracts.ts'

export interface DatabaseDriverOptions {
  /** Resolves the database lazily, so the driver can be configured before the database plugin boots. */
  readonly database: () => Database
  /** Jobs table. Default `factoria_jobs`. */
  readonly table?: string
  /** Failed jobs table. Default `factoria_failed_jobs`. */
  readonly failedTable?: string
  /**
   * A reserved job whose worker never finished it becomes available again after this many ms
   * (crash safety). Must exceed the longest job. Default 300 000.
   */
  readonly visibilityMs?: number
  /** Create the tables on first use (`CREATE TABLE IF NOT EXISTS`). Default true. */
  readonly autoCreate?: boolean
  /**
   * Receives a warning when a stored job carries an actor that is not valid (the job then runs
   * without one). Default: `process.emitWarning`. The `queue()` plugin passes the app logger.
   */
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void }
}

/** Bounds on a stored actor: a row edited by hand, or written by a buggy dispatcher, must not run as anyone. */
const ACTOR_ID_MAX = 255
const ACTOR_TEXT_MAX = 255

/**
 * The actor of a stored job, validated: `id` a non-empty string (≤ 255 characters) or a finite
 * number, `type` and `name` optional strings (≤ 255 characters). Extra fields are dropped. Returns
 * the reason instead when the value is not a valid actor.
 */
function validActor(value: unknown): { readonly actor: Actor } | { readonly reason: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { reason: 'the actor is not an object' }
  const { id, type, name } = value as Record<string, unknown>
  if (typeof id === 'number') {
    if (!Number.isFinite(id)) return { reason: 'the actor id is not a finite number' }
  } else if (typeof id !== 'string' || id === '' || id.length > ACTOR_ID_MAX) {
    return { reason: `the actor id must be a number or a string of 1 to ${ACTOR_ID_MAX} characters` }
  }
  for (const [field, text] of [['type', type], ['name', name]] as const) {
    if (text !== undefined && (typeof text !== 'string' || text.length > ACTOR_TEXT_MAX)) return { reason: `the actor ${field} must be a string of at most ${ACTOR_TEXT_MAX} characters` }
  }
  return { actor: { id, ...(type === undefined ? {} : { type: type as string }), ...(name === undefined ? {} : { name: name as string }) } }
}

/** DDL for the two queue tables on the database's dialect. */
export function queueTablesSql(db: Pick<Database, 'dialect'>, jobs = 'factoria_jobs', failed = 'factoria_failed_jobs'): readonly string[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const t = {
    id: q('id'), queue: q('queue'), name: q('name'), payload: q('payload'), attempts: q('attempts'),
    availableAt: q('available_at'), reservedAt: q('reserved_at'), reservedBy: q('reserved_by'), createdAt: q('created_at'),
    exception: q('exception'), failedAt: q('failed_at'),
  }
  switch (db.dialect.name) {
    case 'postgres':
      return [
        `create table if not exists ${q(jobs)} (${t.id} bigserial primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} text not null, ${t.attempts} integer not null default 0, ${t.availableAt} bigint not null, ${t.reservedAt} bigint null, ${t.reservedBy} varchar(191) null, ${t.createdAt} bigint not null)`,
        `create index if not exists ${q(`${jobs}_queue_available`)} on ${q(jobs)} (${t.queue}, ${t.availableAt})`,
        `create table if not exists ${q(failed)} (${t.id} bigserial primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} text not null, ${t.exception} text not null, ${t.failedAt} bigint not null)`,
      ]
    case 'mysql':
      return [
        `create table if not exists ${q(jobs)} (${t.id} bigint auto_increment primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} longtext not null, ${t.attempts} int not null default 0, ${t.availableAt} bigint not null, ${t.reservedAt} bigint null, ${t.reservedBy} varchar(191) null, ${t.createdAt} bigint not null, key ${q(`${jobs}_queue_available`)} (${t.queue}, ${t.availableAt}))`,
        `create table if not exists ${q(failed)} (${t.id} bigint auto_increment primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} longtext not null, ${t.exception} longtext not null, ${t.failedAt} bigint not null)`,
      ]
    default:
      return [
        `create table if not exists ${q(jobs)} (${t.id} integer primary key autoincrement, ${t.queue} text not null, ${t.name} text not null, ${t.payload} text not null, ${t.attempts} integer not null default 0, ${t.availableAt} integer not null, ${t.reservedAt} integer null, ${t.reservedBy} text null, ${t.createdAt} integer not null)`,
        `create index if not exists ${q(`${jobs}_queue_available`)} on ${q(jobs)} (${t.queue}, ${t.availableAt})`,
        `create table if not exists ${q(failed)} (${t.id} integer primary key autoincrement, ${t.queue} text not null, ${t.name} text not null, ${t.payload} text not null, ${t.exception} text not null, ${t.failedAt} integer not null)`,
      ]
  }
}

/** Creates the queue tables if they do not exist yet. Run it from a migration or at deploy time. */
export async function createQueueTables(db: Database, jobs?: string, failed?: string): Promise<void> {
  for (const statement of queueTablesSql(db, jobs, failed)) await db.rawQuery(statement)
}

/** Builds `sql` with dialect placeholders from `?` markers. */
const compile = (target: Queryable, sql: string): string => {
  let index = 0
  return sql.replace(/\?/g, () => target.dialect.placeholder(index++))
}
const quote = (target: Queryable) => (name: string): string => target.dialect.quoteIdentifier(name)

/**
 * Marks a stored payload that carries the dispatcher's actor: `{"$fct:job":1,"payload":…,"actor":…}`.
 * Only jobs dispatched with an actor are wrapped, so rows without one keep the plain payload JSON they
 * always had, and rows without the envelope read back as "no actor".
 */
const ENVELOPE = '$fct:job'

function asEnvelope(value: unknown): { readonly payload: unknown; readonly actor: Actor | null } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record[ENVELOPE] !== 1 || Object.keys(record).length !== 3 || !('payload' in record) || !('actor' in record)) return undefined
  const actor = record.actor
  if (actor !== null && typeof actor !== 'object') return undefined
  return { payload: record.payload, actor: actor as Actor | null }
}

function encodePayload(payload: unknown, actor: Actor | undefined): string {
  // A payload that itself looks like an envelope is wrapped too (actor null), so it reads back intact.
  if (actor === undefined && asEnvelope(payload) === undefined) return JSON.stringify(payload)
  return JSON.stringify({ [ENVELOPE]: 1, payload, actor: actor ?? null })
}

type Warn = (fields: Record<string, unknown>, message: string) => void

/**
 * The payload and actor of a stored row. An invalid actor is dropped with a warning, never thrown:
 * a job must not fail permanently (and land in the failed table) because of who dispatched it.
 */
function decodePayload(text: string, warn: Warn, where: Record<string, unknown>): { readonly payload: unknown; readonly actor?: Actor } {
  const parsed = JSON.parse(text) as unknown
  const envelope = asEnvelope(parsed)
  if (envelope === undefined) return { payload: parsed }
  if (envelope.actor === null) return { payload: envelope.payload }
  const checked = validActor(envelope.actor)
  if ('actor' in checked) return { payload: envelope.payload, actor: checked.actor }
  warn({ ...where, reason: checked.reason }, `Dropped an invalid actor from a stored job (${checked.reason}); the job runs without an actor.`)
  return { payload: envelope.payload }
}

const defaultWarn: Warn = (fields, message) => process.emitWarning(message, { code: 'FCT_QUEUE_INVALID_ACTOR', detail: JSON.stringify(fields) })

/**
 * The `database` queue driver. Reservation is race-free without an external lock:
 * - PostgreSQL / MySQL / MariaDB: `SELECT … FOR UPDATE SKIP LOCKED` then `UPDATE`, in one transaction;
 * - SQLite: one atomic `UPDATE … WHERE id = (SELECT … LIMIT 1) … RETURNING *`.
 * Reserving counts an attempt, so a job whose worker crashed cannot loop forever.
 */
export function databaseQueueDriver(options: DatabaseDriverOptions): QueueDriver {
  const jobsTable = options.table ?? 'factoria_jobs'
  const failedTable = options.failedTable ?? 'factoria_failed_jobs'
  const visibilityMs = options.visibilityMs ?? 300_000
  const warn: Warn = options.logger === undefined ? defaultWarn : (fields, message) => options.logger?.warn(fields, message)
  const toReserved = (row: Row, attemptsBefore: number): ReservedJob => ({
    id: Number(row.id),
    queue: String(row.queue),
    name: String(row.name),
    ...decodePayload(String(row.payload), warn, { job: String(row.name), jobId: Number(row.id) }),
    attempts: attemptsBefore,
  })
  let ready: Promise<void> | undefined

  const db = (): Database => options.database()
  const ensure = (): Promise<void> => {
    if (options.autoCreate === false) return Promise.resolve()
    ready ??= createQueueTables(db(), jobsTable, failedTable).catch((error: unknown) => {
      ready = undefined
      throw error
    })
    return ready
  }

  async function reserveLocking(database: Database, queue: string, workerId: string, now: number): Promise<ReservedJob | null> {
    return database.transaction(async (trx) => {
      const q = quote(trx)
      const picked = await trx.rawQuery(
        compile(trx, `select * from ${q(jobsTable)} where ${q('queue')} = ? and ${q('available_at')} <= ? and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) order by ${q('id')} limit 1 for update skip locked`),
        [queue, now, now - visibilityMs],
      )
      const row = picked.rows[0]
      if (row === undefined) return null
      await trx.rawQuery(
        compile(trx, `update ${q(jobsTable)} set ${q('reserved_at')} = ?, ${q('reserved_by')} = ?, ${q('attempts')} = ${q('attempts')} + 1 where ${q('id')} = ?`),
        [now, workerId, row.id ?? null],
      )
      return toReserved(row, Number(row.attempts))
    })
  }

  async function reserveAtomic(database: Database, queue: string, workerId: string, now: number): Promise<ReservedJob | null> {
    const q = quote(database)
    const result = await database.rawQuery(
      compile(
        database,
        `update ${q(jobsTable)} set ${q('reserved_at')} = ?, ${q('reserved_by')} = ?, ${q('attempts')} = ${q('attempts')} + 1 where ${q('id')} = (select ${q('id')} from ${q(jobsTable)} where ${q('queue')} = ? and ${q('available_at')} <= ? and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) order by ${q('id')} limit 1) and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) returning *`,
      ),
      [now, workerId, queue, now, now - visibilityMs, now - visibilityMs],
    )
    const row = result.rows[0]
    return row === undefined ? null : toReserved(row, Number(row.attempts) - 1)
  }

  const insertSql = (target: Queryable): string => {
    const q = quote(target)
    return compile(target, `insert into ${q(jobsTable)} (${q('queue')}, ${q('name')}, ${q('payload')}, ${q('attempts')}, ${q('available_at')}, ${q('created_at')}) values (?, ?, ?, 0, ?, ?)`)
  }

  return {
    name: 'database',

    async push(input) {
      const bindings: DbValue[] = [input.queue, input.name, encodePayload(input.payload, input.actor), input.availableAt, Date.now()]
      if (input.transaction !== undefined) {
        // Outbox: the row is written inside the caller's transaction, so a rollback drops it. Only the
        // transaction is used here (never `db`): a SQLite transaction holds its connection.
        const dialectOwner = db()
        await (input.transaction as QueueTransaction).rawQuery(insertSql(dialectOwner), bindings)
        return
      }
      await ensure()
      const database = db()
      await database.rawQuery(insertSql(database), bindings)
    },

    async reserve(queue, workerId, now) {
      await ensure()
      const database = db()
      return database.dialect.name === 'sqlite' ? reserveAtomic(database, queue, workerId, now) : reserveLocking(database, queue, workerId, now)
    },

    async complete(job) {
      const database = db()
      const q = quote(database)
      await database.rawQuery(compile(database, `delete from ${q(jobsTable)} where ${q('id')} = ?`), [Number(job.id)])
    },

    async release(job, availableAt) {
      const database = db()
      const q = quote(database)
      await database.rawQuery(
        compile(database, `update ${q(jobsTable)} set ${q('reserved_at')} = null, ${q('reserved_by')} = null, ${q('available_at')} = ? where ${q('id')} = ?`),
        [availableAt, Number(job.id)],
      )
    },

    async fail(job, error) {
      const database = db()
      await database.transaction(async (trx) => {
        const q = quote(trx)
        await trx.rawQuery(
          compile(trx, `insert into ${q(failedTable)} (${q('queue')}, ${q('name')}, ${q('payload')}, ${q('exception')}, ${q('failed_at')}) values (?, ?, ?, ?, ?)`),
          [job.queue, job.name, encodePayload(job.payload, job.actor), error.stack ?? error.message, Date.now()],
        )
        await trx.rawQuery(compile(trx, `delete from ${q(jobsTable)} where ${q('id')} = ?`), [Number(job.id)])
      })
    },

    async failed() {
      await ensure()
      const database = db()
      const q = quote(database)
      const result = await database.rawQuery(`select * from ${q(failedTable)} order by ${q('id')}`)
      return result.rows.map((row): FailedJob => ({
        id: Number(row.id),
        queue: String(row.queue),
        name: String(row.name),
        ...decodePayload(String(row.payload), warn, { failedJob: String(row.name), failedJobId: Number(row.id) }),
        exception: String(row.exception),
        failedAt: Temporal.Instant.fromEpochMilliseconds(Number(row.failed_at)).toString(),
      }))
    },

    async retryFailed(id) {
      await ensure()
      return db().transaction(async (trx) => {
        const q = quote(trx)
        const found = await trx.rawQuery(compile(trx, `select * from ${q(failedTable)} where ${q('id')} = ?`), [Number(id)])
        const row = found.rows[0]
        if (row === undefined) return false
        await trx.rawQuery(insertSql(trx), [String(row.queue), String(row.name), String(row.payload), 0, Date.now()])
        await trx.rawQuery(compile(trx, `delete from ${q(failedTable)} where ${q('id')} = ?`), [Number(id)])
        return true
      })
    },

    async size(queue) {
      await ensure()
      const database = db()
      const q = quote(database)
      const result = await database.rawQuery(compile(database, `select count(*) as ${q('total')} from ${q(jobsTable)} where ${q('queue')} = ?`), [queue])
      return Number(result.rows[0]?.total ?? 0)
    },

    async stats(queue, now): Promise<QueueStats> {
      await ensure()
      const database = db()
      const q = quote(database)
      const expiredBefore = now - visibilityMs
      const filter = queue === undefined ? '' : ` where ${q('queue')} = ?`
      const jobsResult = await database.rawQuery(
        compile(
          database,
          `select coalesce(sum(case when (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) and ${q('available_at')} <= ? then 1 else 0 end), 0) as ${q('waiting')}, coalesce(sum(case when (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) and ${q('available_at')} > ? then 1 else 0 end), 0) as ${q('delayed')}, coalesce(sum(case when ${q('reserved_at')} is not null and ${q('reserved_at')} > ? then 1 else 0 end), 0) as ${q('running')} from ${q(jobsTable)}${filter}`,
        ),
        queue === undefined ? [expiredBefore, now, expiredBefore, now, expiredBefore] : [expiredBefore, now, expiredBefore, now, expiredBefore, queue],
      )
      const failedResult = await database.rawQuery(
        compile(database, `select count(*) as ${q('total')} from ${q(failedTable)}${filter}`),
        queue === undefined ? [] : [queue],
      )
      const row = jobsResult.rows[0]
      return {
        waiting: Number(row?.waiting ?? 0),
        delayed: Number(row?.delayed ?? 0),
        running: Number(row?.running ?? 0),
        failed: Number(failedResult.rows[0]?.total ?? 0),
      }
    },

    async cancel(id, now) {
      const numericId = typeof id === 'number' ? id : Number(id)
      if (!Number.isSafeInteger(numericId) || numericId <= 0) return false
      await ensure()
      const database = db()
      const q = quote(database)
      const result = await database.rawQuery(
        compile(database, `delete from ${q(jobsTable)} where ${q('id')} = ? and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?)`),
        [numericId, now - visibilityMs],
      )
      return result.rowCount > 0
    },
  }
}
