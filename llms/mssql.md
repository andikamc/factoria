# @factoria-js/mssql

- **Version**: `1.0.0`
- **Directory**: `packages/mssql`
- **Description**: Factoria database driver for Microsoft SQL Server (tedious via mssql)

## README

# @factoria-js/mssql

SQL Server driver for `@factoria-js/database`. It talks TDS through `mssql` (over `tedious`, pure JavaScript), which is imported on first connect, so an app that never uses SQL Server never loads it.

<!-- no-test -->
```ts
import { createDatabaseManager, defineDatabaseConfig } from '@factoria-js/database'
import { mssql } from '@factoria-js/mssql'

const db = createDatabaseManager(
  defineDatabaseConfig({
    default: 'main',
    connections: { main: mssql({ host: '127.0.0.1', user: 'sa', password: process.env.MSSQL_PASSWORD ?? '', database: 'app' }) },
  }),
)
const rows = await db.from('users').where('id', 1).orderBy('id').limit(10).get()
console.log(rows.length)
await db.close()
```

## Dialect

- Identifiers are bracket-quoted (`[users]`); bindings are `@p1, @p2, …` with an explicit SQL type per value.
- Pagination is `order by … offset @p rows fetch next @p rows only`; a query without `orderBy()` gets `order by (select null)`.
- `insert` uses `OUTPUT inserted.*`, so the generated rows come back like `RETURNING`.
- Values: `bit` ↔ boolean, `bigint` ↔ `number | bigint` (every digit kept), `date` ↔ `Temporal.PlainDate`, `datetime2` ↔ `Temporal.PlainDateTime`, `datetimeoffset` ↔ `Temporal.Instant`, microseconds kept.
- Savepoints are `save transaction` / `rollback transaction`. DDL is transactional.
- Schema builder and migrations: `increments()` is `int identity(1,1) primary key`, `addColumn` writes `alter table [t] add …`, `renameColumn` runs `sp_rename`, `dropColumn` first drops the column's default constraint, `dropIndex` is `drop index if exists [i] on [t]`, and `hasTable`/`columns` read `sys.tables` and `INFORMATION_SCHEMA.COLUMNS` of the current schema (ADR 0014).
- Cancellation sends a TDS attention (`request.cancel()`), and the connection stays pooled.
- Errors are `FCT_E071` with the SQL Server error number in `meta.engineCode` (2627 unique, 547 foreign key, 515 not null).

## Conformance

`FCT_REQUIRE_DOCKER=1 node --no-warnings --test packages/mssql/test/conformance.test.ts` starts a throwaway container, runs the conformance cases, and removes the container. On x64 the image is `mcr.microsoft.com/mssql/server:2022-latest`. On arm64 it is `mcr.microsoft.com/azure-sql-edge:latest`, because the amd64 SQL Server image cannot start under QEMU. `FCT_MSSQL_IMAGE` overrides the image. Every area runs, including `migrations`.

## Public entry point

`packages/mssql/src/index.ts`

```ts
/**
 * SQL Server driver. `mssql` (over tedious, pure-JavaScript TDS) is imported inside
 * `connect()`, never at module load.
 *
 * Engine specifics handled here:
 * - Bindings are typed parameters `@p1…` (`sp_executesql`); statements without bindings run as a plain batch.
 * - tedious hands dates back as `Date` (UTC) plus a hidden `nanosecondsDelta`; they become Temporal values with
 *   microseconds: `date` → PlainDate, `datetime2` → PlainDateTime, `datetimeoffset` → Instant. `bigint` comes back
 *   as text and becomes `number | bigint`.
 * - Inserts use `OUTPUT inserted.*` (dialect hook), so there is no `insertId`.
 * - Savepoints are `save transaction` / `rollback transaction <name>`; SQL Server has no release.
 * - Cancellation sends a TDS attention (`request.cancel()`); the connection stays in the pool.
 */
import { FactoriaError } from '@factoria-js/core'
import { toInteger } from '@factoria-js/database'
import type { ColumnType, ConnectionConfig, DatabaseDriver, DbValue, DriverConnection, DriverTransaction, QueryOptions, QueryResult, Row } from '@factoria-js/database'
import type * as Mssql from 'mssql'
import { mssqlDialect } from './dialect.ts'

export { mssqlColumnSql, mssqlDialect } from './dialect.ts'

export interface MssqlOptions {
  readonly host: string
  readonly port?: number
  readonly user: string
  readonly password: string
  readonly database: string
  /** TLS to the server. Default false; `trustServerCertificate` accepts a self-signed certificate. */
  readonly encrypt?: boolean
  readonly trustServerCertificate?: boolean
  readonly pool?: { readonly max?: number }
}

type MssqlModule = typeof Mssql

/** SQL Server error numbers that mean the connection, not the statement, failed. */
const CONNECTION_CODES: ReadonlySet<string> = new Set(['ELOGIN', 'ETIMEOUT', 'ESOCKET', 'ECONNCLOSED', 'EINSTLOOKUP', 'ENOTOPEN'])

interface Context {
  readonly sql: MssqlModule
  readonly pool: Mssql.ConnectionPool
  readonly target: string
  readonly secrets: readonly string[]
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('The query was aborted', 'AbortError')
}

function scrub(context: Context, message: string): string {
  let out = message
  for (const secret of context.secrets) if (secret.length > 0) out = out.split(secret).join('***')
  return out
}

/** SQL Server echoes duplicate key values in the message ("The duplicate key value is (…)"); bound values never leak. */
function redact(message: string, bindings: readonly DbValue[]): string {
  let out = message
  for (const binding of bindings) {
    if (typeof binding !== 'string' && typeof binding !== 'number' && typeof binding !== 'bigint') continue
    const text = String(binding)
    if (text.length === 0) continue
    out = out.split(`(${text})`).join('(?)').split(`'${text}'`).join("'?'")
    if (text.length >= 4) out = out.split(text).join('?')
  }
  return out
}

function connectionError(context: Context, error: unknown): FactoriaError {
  const reason = error instanceof Error ? error.message : String(error)
  const engineCode = (error as { code?: unknown } | null)?.code
  return new FactoriaError('FCT_E070', `Could not connect to SQL Server at ${context.target}: ${scrub(context, reason)}`, {
    cause: error,
    meta: { driver: 'mssql', ...(typeof engineCode === 'string' ? { engineCode } : {}) },
  })
}

function queryError(context: Context, error: unknown, bindings: readonly DbValue[]): FactoriaError {
  if (error instanceof FactoriaError) return error
  const raw = error as { code?: unknown; number?: unknown; state?: unknown; class?: unknown; message?: unknown; originalError?: { info?: { number?: unknown } } } | null
  if (typeof raw?.code === 'string' && CONNECTION_CODES.has(raw.code)) return connectionError(context, error)
  const text = typeof raw?.message === 'string' ? raw.message : String(error)
  const meta: Record<string, unknown> = { driver: 'mssql' }
  const number = typeof raw?.number === 'number' ? raw.number : raw?.originalError?.info?.number
  if (typeof number === 'number') meta.engineCode = number
  else if (typeof raw?.code === 'string') meta.engineCode = raw.code
  if (typeof raw?.state === 'number') meta.state = raw.state
  // "Violation of UNIQUE KEY constraint 'UQ__…'" / "conflicted with the FOREIGN KEY constraint "FK__…"".
  const constraint = /constraint ['"]([^'"]+)['"]/.exec(text)
  if (constraint?.[1] !== undefined) meta.constraint = constraint[1]
  return new FactoriaError('FCT_E071', scrub(context, redact(text, bindings)), { cause: error, meta })
}

// ── values ─────────────────────────────────────────────────────────────────────

/** Adds `@p1…` inputs with an explicit SQL type, so numbers, bigints and bytes keep their meaning. */
function addInputs(sql: MssqlModule, request: Mssql.Request, bindings: readonly DbValue[]): void {
  bindings.forEach((binding, index) => {
    const name = `p${index + 1}`
    const value = mssqlDialect.toDriver(binding)
    if (value === null || value === undefined) request.input(name, sql.NVarChar(1), null)
    else if (typeof value === 'boolean') request.input(name, sql.Bit, value)
    else if (typeof value === 'bigint') request.input(name, sql.BigInt, value)
    else if (typeof value === 'number') {
      if (Number.isInteger(value)) request.input(name, value >= -2_147_483_648 && value <= 2_147_483_647 ? sql.Int : sql.BigInt, value)
      else request.input(name, sql.Float, value)
    } else if (value instanceof Uint8Array) request.input(name, sql.VarBinary(sql.MAX), Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    else {
      const text = String(value)
      request.input(name, text.length <= 4000 ? sql.NVarChar(Math.max(1, text.length)) : sql.NVarChar(sql.MAX), text)
    }
  })
}

interface ColumnMeta {
  readonly name: string
  readonly declaration: string
}

function columnsOf(columns: Mssql.IColumnMetadata | undefined): ColumnMeta[] {
  if (columns === undefined) return []
  return Object.values(columns)
    .toSorted((a, b) => a.index - b.index)
    .map((column) => ({ name: column.name, declaration: String((column.type as { declaration?: unknown } | undefined)?.declaration ?? '').toLowerCase() }))
}

/** Sub-millisecond part of a tedious date in 100 ns units (0…9999). */
function ticksOf(value: Date): number {
  const delta = (value as Date & { nanosecondsDelta?: number }).nanosecondsDelta ?? 0
  return Math.round(delta * 1e7)
}

function plainDateTimeOf(value: Date): Temporal.PlainDateTime {
  const ticks = ticksOf(value)
  return new Temporal.PlainDateTime(
    value.getUTCFullYear(),
    value.getUTCMonth() + 1,
    value.getUTCDate(),
    value.getUTCHours(),
    value.getUTCMinutes(),
    value.getUTCSeconds(),
    value.getUTCMilliseconds(),
    Math.floor(ticks / 10),
    (ticks % 10) * 100,
  )
}

function convert(value: unknown, declaration: string): DbValue {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    if (declaration === 'date') return new Temporal.PlainDate(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate())
    if (declaration === 'datetimeoffset') return Temporal.Instant.fromEpochNanoseconds(BigInt(value.getTime()) * 1_000_000n + BigInt(ticksOf(value)) * 100n)
    return plainDateTimeOf(value)
  }
  if (declaration === 'bigint' && (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint')) return toInteger(value)
  if (Buffer.isBuffer(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
  const type: ColumnType | undefined = declaration === 'bit' ? 'boolean' : undefined
  return mssqlDialect.fromDriver(value, type)
}

function convertRow(columns: readonly ColumnMeta[], raw: Record<string, unknown>): Row {
  const out: Record<string, DbValue> = Object.create(null)
  for (const column of columns) out[column.name] = convert(raw[column.name], column.declaration)
  return out
}

// ── running statements ─────────────────────────────────────────────────────────

type RequestSource = () => Mssql.Request

const WRITE = /^\s*(insert|update|delete|merge)\b/i

async function run<R extends Row>(context: Context, source: RequestSource, sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions): Promise<QueryResult<R>> {
  const signal = options?.signal
  if (isAborted(signal)) throw abortError(signal!)
  const request = source()
  addInputs(context.sql, request, bindings)
  let onAbort: (() => void) | undefined
  if (signal !== undefined) {
    onAbort = () => request.cancel()
    signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const result = bindings.length === 0 ? await request.batch(sql) : await request.query(sql)
    const columns = columnsOf(result.recordset?.columns)
    const rows = (result.recordset ?? []).map((raw) => convertRow(columns, raw as Record<string, unknown>) as R)
    const affected = (result.rowsAffected ?? []).reduce((sum, count) => sum + count, 0)
    return { rows, rowCount: WRITE.test(sql) ? (rows.length > 0 ? rows.length : affected) : 0, insertId: undefined }
  } catch (error) {
    if (isAborted(signal)) throw abortError(signal!)
    throw queryError(context, error, bindings)
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
  }
}

/** Rows one at a time with backpressure: the request pauses while the consumer is behind, and is cancelled on early exit. */
async function* stream<R extends Row>(context: Context, source: RequestSource, sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions): AsyncIterable<R> {
  const signal = options?.signal
  if (isAborted(signal)) throw abortError(signal!)
  const request = source()
  request.stream = true
  addInputs(context.sql, request, bindings)
  const buffer: Row[] = []
  let columns: ColumnMeta[] = []
  let finished = false
  let failure: unknown
  let paused = false
  let wake: (() => void) | undefined
  const notify = (): void => {
    const next = wake
    wake = undefined
    next?.()
  }
  request.on('recordset', (meta: Mssql.IColumnMetadata) => {
    columns = columnsOf(meta)
  })
  request.on('row', (raw: Record<string, unknown>) => {
    buffer.push(convertRow(columns, raw))
    if (buffer.length >= 200 && !paused) {
      paused = true
      request.pause()
    }
    notify()
  })
  request.on('error', (error: unknown) => {
    failure ??= error
    notify()
  })
  request.on('done', () => {
    finished = true
    notify()
  })
  const onAbort = (): void => request.cancel()
  signal?.addEventListener('abort', onAbort, { once: true })
  // Stream mode reports through the events above; the callback only completes the call.
  if (bindings.length === 0) request.batch(sql, () => undefined)
  else request.query(sql, () => undefined)
  try {
    for (;;) {
      if (isAborted(signal)) throw abortError(signal!)
      if (buffer.length > 0) {
        const row = buffer.shift() as R
        if (paused && buffer.length < 50) {
          paused = false
          request.resume()
        }
        yield row
        continue
      }
      if (failure !== undefined) throw queryError(context, failure, bindings)
      if (finished) return
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (!finished) {
      // Early exit: stop the server and wait until the connection is released.
      const done = new Promise<void>((resolve) => {
        if (finished) resolve()
        else request.once('done', () => resolve())
        request.once('error', () => resolve())
      })
      if (paused) request.resume()
      request.cancel()
      await done
    }
  }
}

// ── transactions ───────────────────────────────────────────────────────────────

let savepointCounter = 0

function makeTransaction(context: Context, transaction: Mssql.Transaction): DriverTransaction {
  // One statement at a time on the transaction's connection; tedious cannot interleave requests.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work)
    queue = next.catch(() => undefined)
    return next
  }
  const source: RequestSource = () => new context.sql.Request(transaction)
  const query = <R extends Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): Promise<QueryResult<R>> => serial(() => run<R>(context, source, sql, bindings, options))
  async function* streamRows<R extends Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): AsyncIterable<R> {
    // Hold the transaction's queue until the stream is drained or abandoned.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const turn = queue
    queue = turn.then(() => held)
    await turn
    try {
      yield* stream<R>(context, source, sql, bindings, options)
    } finally {
      release()
    }
  }
  const savepoint = async (): Promise<DriverTransaction> => {
    const name = `fct_sp_${++savepointCounter}`
    await query(`save transaction ${name}`)
    const nested: DriverTransaction = {
      dialect: mssqlDialect,
      query,
      stream: streamRows,
      // SQL Server has no RELEASE SAVEPOINT: the work simply stays part of the outer transaction.
      commit: async () => undefined,
      rollback: async () => {
        await query(`rollback transaction ${name}`)
      },
      savepoint,
    }
    return nested
  }
  return {
    dialect: mssqlDialect,
    query,
    stream: streamRows,
    commit: async () => {
      await queue
      try {
        await transaction.commit()
      } catch (error) {
        throw queryError(context, error, [])
      }
    },
    rollback: async () => {
      await queue
      try {
        await transaction.rollback()
      } catch (error) {
        // The server already rolled back (e.g. XACT_ABORT or a fatal error): nothing is left to undo.
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'EABORT' || code === 'ENOTBEGUN') return
        throw queryError(context, error, [])
      }
    },
    savepoint,
  }
}

// ── driver ─────────────────────────────────────────────────────────────────────

async function loadMssql(): Promise<MssqlModule> {
  try {
    const mod = (await import('mssql')) as MssqlModule & { default?: MssqlModule }
    return typeof mod.ConnectionPool === 'function' ? mod : (mod.default as MssqlModule)
  } catch (error) {
    throw new FactoriaError('FCT_E070', 'The "mssql" package is required for the SQL Server driver. Install it: pnpm add mssql', { cause: error, meta: { driver: 'mssql' } })
  }
}

export const mssqlDriver: DatabaseDriver<MssqlOptions> = {
  name: 'mssql',
  dialect: mssqlDialect,
  async connect(options: MssqlOptions): Promise<DriverConnection> {
    const sql = await loadMssql()
    const pool = new sql.ConnectionPool({
      server: options.host,
      port: options.port ?? 1433,
      user: options.user,
      password: options.password,
      database: options.database,
      pool: { max: options.pool?.max ?? 10, min: 0 },
      connectionTimeout: 15_000,
      requestTimeout: 0,
      options: { encrypt: options.encrypt ?? false, trustServerCertificate: options.trustServerCertificate ?? true, useUTC: true, enableArithAbort: true },
    })
    const context: Context = { sql, pool, target: `${options.host}:${options.port ?? 1433}/${options.database}`, secrets: [options.password] }
    pool.on('error', () => undefined)
    try {
      await pool.connect()
    } catch (error) {
      await pool.close().catch(() => undefined)
      throw connectionError(context, error)
    }
    const source: RequestSource = () => new sql.Request(pool)
    return {
      dialect: mssqlDialect,
      query: (text, bindings, queryOptions) => run(context, source, text, bindings, queryOptions),
      stream: (text, bindings, queryOptions) => stream(context, source, text, bindings, queryOptions),
      async begin(): Promise<DriverTransaction> {
        const transaction = new sql.Transaction(pool)
        try {
          await transaction.begin()
        } catch (error) {
          throw queryError(context, error, [])
        }
        return makeTransaction(context, transaction)
      },
      async close(closeOptions?: { readonly timeout?: number }): Promise<void> {
        const timeout = closeOptions?.timeout
        if (timeout === undefined) {
          await pool.close()
          return
        }
        let timer: NodeJS.Timeout | undefined
        const expired = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeout)
          timer.unref()
        })
        try {
          await Promise.race([pool.close(), expired])
        } finally {
          clearTimeout(timer)
        }
      },
    }
  },
}

/** A SQL Server connection config: `mssql({ host: '127.0.0.1', user: 'sa', password, database: 'app' })`. */
export function mssql(options: MssqlOptions): ConnectionConfig<MssqlOptions> {
  return { dialect: mssqlDialect, driver: async () => mssqlDriver, options, ...(options.pool === undefined ? {} : { pool: options.pool }) }
}
```
