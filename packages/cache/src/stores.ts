import { isDeepStrictEqual } from 'node:util'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { Database, DbValue } from '@factoria-js/database/contracts'
import type { CacheStore, DatabaseStoreOptions, StoreConfig } from './contracts.ts'

function storeFailed(error: unknown): FactoriaError {
  if (isFactoriaError(error) && error.code === 'FCT_E097') return error
  return new FactoriaError('FCT_E097', `The cache store failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
}

function expiry(ttlMs: number | undefined): number | undefined {
  if (ttlMs === undefined) return undefined
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new FactoriaError('FCT_E097', `The cache ttl must be a non-negative number of milliseconds, got ${String(ttlMs)}.`)
  return Date.now() + ttlMs
}

function asNumber(value: unknown, key: string): number {
  const number = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(number)) throw new FactoriaError('FCT_E097', `Cannot increment "${key}": the stored value is not a number.`)
  return number
}

// ─────────────────────────────────────────────────────────────────────────────
// Memory
// ─────────────────────────────────────────────────────────────────────────────

interface MemoryEntry {
  value: unknown
  expiresAt: number | undefined
}

/** An in-process store: a `Map` with expiry. Values are structured-cloned on the way in and out. */
export function createMemoryStore(): CacheStore {
  const entries = new Map<string, MemoryEntry>()
  const live = (key: string): MemoryEntry | undefined => {
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      entries.delete(key)
      return undefined
    }
    return entry
  }
  return {
    async get<T = unknown>(key: string) {
      const entry = live(key)
      return entry === undefined ? undefined : (structuredClone(entry.value) as T)
    },
    async put(key, value, ttlMs) {
      entries.set(key, { value: structuredClone(value), expiresAt: expiry(ttlMs) })
    },
    async forget(key) {
      const existed = live(key) !== undefined
      entries.delete(key)
      return existed
    },
    async increment(key, by = 1, ttlMs) {
      const entry = live(key)
      if (entry === undefined) {
        entries.set(key, { value: by, expiresAt: expiry(ttlMs) })
        return by
      }
      const next = asNumber(entry.value, key) + by
      entry.value = next
      return next
    },
    async add(key, value, ttlMs) {
      if (live(key) !== undefined) return false
      entries.set(key, { value: structuredClone(value), expiresAt: expiry(ttlMs) })
      return true
    },
    async flush() {
      entries.clear()
    },
    async forgetIfEquals(key, value) {
      const entry = live(key)
      if (entry === undefined || !isDeepStrictEqual(entry.value, value)) return false
      entries.delete(key)
      return true
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Database
// ─────────────────────────────────────────────────────────────────────────────

const UNIQUE_CODES = new Set<unknown>([1555, 2067, 1062, '23505'])

/** True for the FCT_E071 raised by a primary-key or unique violation on any engine. */
function isUniqueViolation(error: unknown): boolean {
  if (!isFactoriaError(error) || error.code !== 'FCT_E071') return false
  if (UNIQUE_CODES.has(error.meta.engineCode) || UNIQUE_CODES.has(error.meta.code)) return true
  return /unique|duplicate|primary key/i.test(error.message)
}

type Row = Readonly<Record<string, DbValue>>

const isExpired = (row: Row): boolean => row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= Date.now()
const expiresAtOf = (row: Row): DbValue => (row.expires_at === undefined ? null : row.expires_at)

/**
 * A store in a SQL table (`key` primary, `value` JSON text, `expires_at` ms). The table is created
 * on first use. `add` is an INSERT and a unique violation means "exists", so locks work across
 * processes sharing the database. Every read-modify-write is a compare-and-swap on the stored text,
 * so no statement depends on dialect-specific SQL.
 */
export function createDatabaseStore(options: DatabaseStoreOptions): CacheStore {
  const table = options.table ?? 'factoria_cache'
  let ready: Promise<void> | undefined

  async function create(db: Database): Promise<void> {
    if (await db.schema.hasTable(table)) return
    const before = db.schema.toSQL().length
    db.schema.createTable(table, (t) => {
      t.string('key', 255).primary()
      t.text('value')
      t.bigInteger('expires_at').nullable()
    })
    const statements = db.schema.toSQL().slice(before)
    try {
      for (const statement of statements) await db.rawQuery(statement)
    } catch (error) {
      // Another process may have created it between the check and the statement.
      if (!(await db.schema.hasTable(table))) throw error
    }
  }

  async function open(): Promise<Database> {
    const db = options.database()
    ready ??= create(db).catch((error: unknown) => {
      ready = undefined
      throw error
    })
    await ready
    return db
  }

  const rowOf = (db: Database, key: string): Promise<Row | undefined> => db.from(table).where('key', key).first()

  /** Deletes the row only if it is still the expired one we saw. */
  async function dropExpired(db: Database, key: string, row: Row): Promise<void> {
    await db.from(table).where('key', key).where('expires_at', Number(row.expires_at)).delete()
  }

  async function guard<T>(work: (db: Database) => Promise<T>): Promise<T> {
    try {
      return await work(await open())
    } catch (error) {
      throw storeFailed(error)
    }
  }

  const insert = async (db: Database, key: string, text: string, expiresAt: number | undefined): Promise<boolean> => {
    try {
      await db.from(table).insert({ key, value: text, expires_at: expiresAt ?? null })
      return true
    } catch (error) {
      if (isUniqueViolation(error)) return false
      throw error
    }
  }

  return {
    get: <T = unknown>(key: string) =>
      guard(async (db) => {
        const row = await rowOf(db, key)
        if (row === undefined) return undefined
        if (isExpired(row)) {
          await dropExpired(db, key, row)
          return undefined
        }
        return JSON.parse(String(row.value)) as T
      }),
    put: (key, value, ttlMs) =>
      guard(async (db) => {
        const text = JSON.stringify(value)
        if (text === undefined) throw new FactoriaError('FCT_E097', `The value for "${key}" has no JSON form.`)
        const expiresAt = expiry(ttlMs)
        for (;;) {
          const changed = await db.from(table).where('key', key).update({ value: text, expires_at: expiresAt ?? null })
          if (changed > 0 || (await insert(db, key, text, expiresAt))) return
        }
      }),
    forget: (key) =>
      guard(async (db) => {
        const row = await rowOf(db, key)
        if (row === undefined) return false
        const deleted = (await db.from(table).where('key', key).delete()) > 0
        return deleted && !isExpired(row)
      }),
    increment: (key, by = 1, ttlMs) =>
      guard(async (db) => {
        for (;;) {
          const row = await rowOf(db, key)
          if (row === undefined || isExpired(row)) {
            if (row !== undefined) await dropExpired(db, key, row)
            if (await insert(db, key, String(by), expiry(ttlMs))) return by
            continue
          }
          const next = asNumber(JSON.parse(String(row.value)), key) + by
          const guarded = db.from(table).where('key', key).where('value', String(row.value))
          const withExpiry = expiresAtOf(row) === null ? guarded.whereNull('expires_at') : guarded.where('expires_at', expiresAtOf(row))
          const changed = await withExpiry.update({ value: String(next) })
          if (changed > 0) return next
        }
      }),
    add: (key, value, ttlMs) =>
      guard(async (db) => {
        const text = JSON.stringify(value)
        if (text === undefined) throw new FactoriaError('FCT_E097', `The value for "${key}" has no JSON form.`)
        for (;;) {
          if (await insert(db, key, text, expiry(ttlMs))) return true
          const row = await rowOf(db, key)
          // Deleted between our INSERT and SELECT: try again.
          if (row === undefined) continue
          if (!isExpired(row)) return false
          await dropExpired(db, key, row)
        }
      }),
    flush: () =>
      guard(async (db) => {
        await db.from(table).whereNotNull('key').delete()
      }),
    forgetIfEquals: (key, value) =>
      guard(async (db) => {
        const text = JSON.stringify(value)
        if (text === undefined) return false
        const row = await rowOf(db, key)
        if (row === undefined || String(row.value) !== text || isExpired(row)) return false
        return (await db.from(table).where('key', key).where('value', text).delete()) > 0
      }),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Failover
// ─────────────────────────────────────────────────────────────────────────────

/** Tries each store in order; the first that answers wins. When all fail: FCT_E097. */
export function createFailoverStore(stores: readonly CacheStore[]): CacheStore {
  if (stores.length === 0) throw new FactoriaError('FCT_E097', 'failoverStore() needs at least one store.')
  async function first<T>(call: (store: CacheStore) => Promise<T>): Promise<T> {
    const failures: unknown[] = []
    for (const store of stores) {
      try {
        return await call(store)
      } catch (error) {
        failures.push(error)
      }
    }
    throw new FactoriaError('FCT_E097', `Every cache store failed (${stores.length}): ${failures.map((error) => (error instanceof Error ? error.message : String(error))).join('; ')}`, {
      cause: new AggregateError(failures),
    })
  }
  return {
    get: <T = unknown>(key: string) => first((store) => store.get<T>(key)),
    put: (key, value, ttlMs) => first((store) => store.put(key, value, ttlMs)),
    forget: (key) => first((store) => store.forget(key)),
    increment: (key, by, ttlMs) => first((store) => store.increment(key, by, ttlMs)),
    add: (key, value, ttlMs) => first((store) => store.add(key, value, ttlMs)),
    flush: () => first((store) => store.flush()),
    forgetIfEquals: (key, value) => first((store) => store.forgetIfEquals(key, value)),
    async close() {
      for (const store of stores) await store.close?.()
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Config helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Config for an in-process store. */
export function memoryStore(): StoreConfig {
  return { create: () => createMemoryStore() }
}

/** Config for a SQL-table store; share the table between processes to share locks. */
export function databaseStore(options: DatabaseStoreOptions): StoreConfig {
  return { create: () => createDatabaseStore(options) }
}

/** Config for a failover chain of other stores, by configured name or inline config. */
export function failoverStore(stores: readonly (string | StoreConfig)[]): StoreConfig {
  return { create: (resolve) => createFailoverStore(stores.map((entry) => (typeof entry === 'string' ? resolve(entry) : entry.create(resolve)))) }
}
