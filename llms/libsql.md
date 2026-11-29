# @factoria-js/libsql

- **Version**: `1.0.2`
- **Directory**: `packages/libsql`
- **Description**: Factoria database driver for libSQL / Turso (sqld over HTTP, SQLite dialect)

## README

# @factoria-js/libsql

libSQL / Turso driver for `@factoria-js/database`. It talks to a libSQL server (`sqld`) over HTTP through `@libsql/client`, so no native addon is loaded. libSQL speaks SQLite's SQL, so the driver reuses the SQLite dialect: the query builder, schema builder and migrations behave exactly as on SQLite.

```ts
import { createDatabaseManager, defineDatabaseConfig } from '@factoria-js/database'
import { libsql } from '@factoria-js/libsql'

const db = createDatabaseManager(
  defineDatabaseConfig({
    default: 'main',
    connections: { main: libsql({ url: 'http://127.0.0.1:8080' }) },
  }),
)
const rows = await db.from('users').where('id', 1).get()
console.log(rows.length)
await db.close()
```

For Turso, pass the database URL and token:

<!-- no-test -->
```ts
libsql({ url: 'libsql://my-db.turso.io', authToken: process.env.TURSO_TOKEN })
```

## Differences from SQLite

- **Cancellation:** Hrana has no server-side cancel. An aborted signal rejects the query on the client; the statement may still finish on the server. The conformance cancellation cases are skipped because SQLite has no `sleep()` function to run their long query.
- **Isolation:** one transaction runs on one Hrana stream. Pool-isolation cases are SQLite-scoped and skipped like on SQLite.
- **Streaming:** rows of one statement are read in one response and then yielded one at a time.

## Conformance

`FCT_REQUIRE_DOCKER=1 node --no-warnings --test packages/libsql/test/conformance.test.ts` starts `ghcr.io/tursodatabase/libsql-server:latest`, runs the 48 cases, and removes the container: 43 pass, 5 skipped (3 do not apply to SQLite, 2 cancellation).

## Public entry point

`packages/libsql/src/index.ts`

```ts
import { FactoriaError } from '@factoria-js/core'
import { sqliteColumnType, sqliteDialect, toInteger } from '@factoria-js/database'
import type { ConnectionConfig, DatabaseDriver, DbValue, Dialect, DriverConnection, DriverTransaction, QueryOptions, QueryResult, Row } from '@factoria-js/database'
import type { Client, InStatement, InValue, ResultSet, Transaction } from '@libsql/client'

export interface LibsqlOptions {
  /** `http://`, `https://`, `libsql://` (Turso) or `ws://` URL of a libSQL server (sqld). */
  readonly url: string
  /** Turso / sqld JWT. */
  readonly authToken?: string
}

/** libSQL speaks SQLite's SQL, so it reuses the SQLite dialect unchanged. */
export const libsqlDialect: Dialect = sqliteDialect

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('The query was aborted', 'AbortError')
}

function args(bindings: readonly DbValue[]): InValue[] {
  return bindings.map((value) => libsqlDialect.toDriver(value) as InValue)
}

function queryError(error: unknown): FactoriaError {
  if (error instanceof FactoriaError) return error
  if (error instanceof Error && error.name === 'AbortError') return error as FactoriaError
  const raw = error as { code?: unknown; rawCode?: unknown; message?: unknown }
  const meta: Record<string, unknown> = { driver: 'libsql' }
  if (typeof raw?.code === 'string') meta.engineCode = raw.code
  if (typeof raw?.rawCode === 'number') meta.rawCode = raw.rawCode
  return new FactoriaError('FCT_E071', typeof raw?.message === 'string' ? raw.message : String(error), { cause: error, meta })
}

function toResult<R extends Row>(sql: string, result: ResultSet): QueryResult<R> {
  const types = result.columnTypes.map((declared) => sqliteColumnType(declared))
  const rows = result.rows.map((raw) => {
    const row = Object.create(null) as Record<string, DbValue>
    result.columns.forEach((column, index) => {
      let value: unknown = raw[index]
      if (value instanceof ArrayBuffer) value = new Uint8Array(value)
      if (typeof value === 'bigint') value = toInteger(value)
      row[column] = libsqlDialect.fromDriver(value, types[index])
    })
    return row as R
  })
  const write = /^\s*(insert|update|delete|replace)\b/i.test(sql)
  const rowCount = write ? (result.columns.length > 0 ? rows.length : result.rowsAffected) : 0
  const insertId = /^\s*insert\b/i.test(sql) && result.columns.length === 0 && result.lastInsertRowid !== undefined ? toInteger(result.lastInsertRowid) : undefined
  return { rows, rowCount, insertId }
}

type Executor = { execute(statement: InStatement): Promise<ResultSet> }

/** No server-side cancel over Hrana: an aborted signal rejects before sending and when it fires mid-flight. */
async function run<R extends Row>(target: Executor, sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions): Promise<QueryResult<R>> {
  const signal = options?.signal
  if (signal?.aborted === true) throw abortError(signal)
  const pending = target.execute({ sql, args: args(bindings) })
  if (signal === undefined) {
    try {
      return toResult<R>(sql, await pending)
    } catch (error) {
      throw queryError(error)
    }
  }
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return toResult<R>(sql, await Promise.race([pending, aborted]))
  } catch (error) {
    throw queryError(error)
  } finally {
    signal.removeEventListener('abort', onAbort!)
    pending.catch(() => {})
  }
}

async function* streamRows<R extends Row>(target: Executor, sql: string, bindings?: readonly DbValue[], options?: QueryOptions): AsyncIterable<R> {
  const result = await run<R>(target, sql, bindings, options)
  for (const row of result.rows) {
    if (options?.signal?.aborted === true) throw abortError(options.signal)
    yield row
  }
}

let savepointCounter = 0

function wrapTransaction(tx: Transaction): DriverTransaction {
  let queue: Promise<unknown> = Promise.resolve()
  // Hrana runs one statement at a time per stream; serialise so concurrent callers do not interleave.
  const executor: Executor = {
    execute(statement) {
      const next = queue.then(() => tx.execute(statement))
      queue = next.catch(() => {})
      return next
    },
  }
  const savepoint = (parent: Executor): (() => Promise<DriverTransaction>) => async () => {
    const name = `fct_sp_${++savepointCounter}`
    await parent.execute(`savepoint ${name}`)
    const nested: DriverTransaction = {
      dialect: libsqlDialect,
      query: (sql, bindings, options) => run(executor, sql, bindings, options),
      stream: (sql, bindings, options) => streamRows(executor, sql, bindings, options),
      commit: async () => {
        await executor.execute(`release savepoint ${name}`)
      },
      rollback: async () => {
        await executor.execute(`rollback to savepoint ${name}`)
        await executor.execute(`release savepoint ${name}`)
      },
      savepoint: savepoint(executor),
    }
    return nested
  }
  return {
    dialect: libsqlDialect,
    query: (sql, bindings, options) => run(executor, sql, bindings, options),
    stream: (sql, bindings, options) => streamRows(executor, sql, bindings, options),
    commit: async () => {
      await queue
      await tx.commit()
    },
    rollback: async () => {
      await queue.catch(() => {})
      await tx.rollback()
    },
    savepoint: savepoint(executor),
  }
}

/** The libSQL driver. `@libsql/client` is imported on first connect. */
export const libsqlDriver: DatabaseDriver<LibsqlOptions> = {
  name: 'libsql',
  dialect: libsqlDialect,
  async connect(options) {
    const { createClient } = await import('@libsql/client')
    const client: Client = createClient({ url: options.url, intMode: 'bigint', ...(options.authToken === undefined ? {} : { authToken: options.authToken }) })
    await client.execute('select 1')
    const connection: DriverConnection = {
      dialect: libsqlDialect,
      query: (sql, bindings, queryOptions) => run(client, sql, bindings, queryOptions),
      stream: (sql, bindings, queryOptions) => streamRows(client, sql, bindings, queryOptions),
      begin: async () => wrapTransaction(await client.transaction('write')),
      close: async () => {
        client.close()
      },
    }
    return connection
  },
}

/** A libSQL connection config: `libsql({ url: 'http://127.0.0.1:8080' })`. */
export function libsql(options: LibsqlOptions): ConnectionConfig<LibsqlOptions> {
  return { dialect: libsqlDialect, driver: async () => libsqlDriver, options }
}
```
