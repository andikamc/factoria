/**
 * PostgreSQL driver. `pg` is imported dynamically inside `connect()` so that an app that never
 * uses PostgreSQL never loads it.
 *
 * Engine specifics handled here:
 * - `date`, `timestamp`, `timestamptz`, `json`/`jsonb` come off the wire as text and are converted by the
 *   dialect (Temporal values, JSON as text); `int8` becomes a number when safe, else a bigint.
 * - The session runs in UTC so `timestamptz` text always carries a `+00` offset.
 * - `stream()` uses a server-side cursor (DECLARE … CURSOR, FETCH 100) — no extra dependency.
 * - Cancellation runs `pg_cancel_backend(pid)` from a short-lived second connection.
 * - Savepoints use unique `fct_sp_<n>` names; a finished transaction throws FCT_E076.
 */
import type { ConnectionOptions } from 'node:tls'
import { FactoriaError } from '@factoria-js/core'
import type * as Pg from 'pg'
import type { ColumnType, DatabaseDriver, DbValue, Dialect, DriverConnection, DriverTransaction, QueryOptions, QueryResult, Queryable, Row } from '../contracts.ts'
import { invalidIdentifier, isRowLockRefusal, literal } from '../dialects/base.ts'
import { parseJsonColumn } from '../dialects/base.ts'
import { postgresDialect } from '../dialects/postgres.ts'
import { resolveConnectRetry, withConnectRetry } from '../retry.ts'
import type { ConnectRetry } from '../retry.ts'

export interface PostgresOptions {
  readonly url?: string
  readonly host?: string
  readonly port?: number
  readonly user?: string
  readonly password?: string
  readonly database?: string
  readonly ssl?: boolean | ConnectionOptions
  readonly pool?: { readonly max?: number }
  /**
   * How `numeric` columns (and `SUM()` / `AVG()` results) come back. Default `'string'`, which keeps every digit.
   * `'number'` returns JavaScript numbers, which lose precision above 15 significant digits; use it only when the values stay small.
   */
  readonly numeric?: 'string' | 'number'
  /**
   * How `json` and `jsonb` columns come back. Default `'text'`, the JSON text as stored. `'object'` returns the parsed value;
   * text that is not valid JSON stays text. A JSON column's value is then a `JsonValue`, not a `DbValue`: read it with `rowOf(row).json()`.
   */
  readonly json?: 'text' | 'object'
  /**
   * Session variables applied on every new pooled connection via `SET name = value` (after `SET TIME ZONE 'UTC'`).
   * Names must be plain identifiers (`FCT_E075` otherwise); values are quoted safely as SQL literals.
   */
  readonly session?: Readonly<Record<string, string | number | boolean>>
  /**
   * Retries opening a connection when the server answers 53300 too_many_connections or the connect times out,
   * with jittered backoff. Only connection acquisition is retried, never a query. When retries run out: FCT_E122.
   * Default `{ attempts: 5, maxMs: 2000 }`; `false` fails on the first refusal with FCT_E070.
   */
  readonly connectRetry?: ConnectRetry
}

/**
 * Compiles `postgres({ session })` entries into `SET` statements, validating names as identifiers (`FCT_E075`)
 * and quoting values safely as literals.
 */
export function compilePostgresSessionStatements(session: Readonly<Record<string, string | number | boolean>> | undefined): string[] {
  if (session === undefined) return []
  const statements: string[] = []
  for (const [name, value] of Object.entries(session)) {
    if (name === '*' || name.includes('.*')) throw invalidIdentifier(name)
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new FactoriaError('FCT_E075', `Session setting "${name}" must be a string, number or boolean.`)
    }
    statements.push(`SET ${postgresDialect.quoteIdentifier(name)} = ${literal(value, false)}`)
  }
  return statements
}

type PgModule = typeof Pg

const OID_INT8 = 20
const OID_BOOL = 16
const OID_BYTEA = 17
const OID_JSON = 114
const OID_JSONB = 3802
const OID_UUID = 2950
const OID_DATE = 1082
const OID_TIMESTAMP = 1114
const OID_TIMESTAMPTZ = 1184
const OID_NUMERIC = 1700
/** Types the driver reads as text and converts itself. */
const TEXT_OIDS: ReadonlySet<number> = new Set([OID_INT8, OID_JSON, OID_JSONB, OID_DATE, OID_TIMESTAMP, OID_TIMESTAMPTZ])

const CONNECTION_FAILURE = /connection terminated|timeout exceeded when trying to connect|connect ECONN|getaddrinfo|Connection ended unexpectedly/i
const SQLSTATE = /^[0-9A-Z]{5}$/
const WRITE_COMMANDS: ReadonlySet<string> = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE'])

interface Context {
  readonly pg: PgModule
  readonly pool: Pg.Pool
  readonly clientConfig: Pg.ClientConfig
  readonly dialect: Dialect
  readonly target: string
  readonly secrets: readonly string[]
  /** `json` option: `'object'` parses json and jsonb columns. */
  readonly json: 'text' | 'object'
  counter: number
}

interface Lease {
  readonly client: Pg.PoolClient
  readonly inTransaction: boolean
  /** `failed` destroys the client instead of returning it to the pool. */
  release(failed: boolean): void
}

function columnTypeOf(oid: number): ColumnType | undefined {
  switch (oid) {
    case OID_INT8:
      return 'bigInteger'
    case OID_BOOL:
      return 'boolean'
    case OID_BYTEA:
      return 'binary'
    case OID_JSON:
    case OID_JSONB:
      return 'json'
    case OID_UUID:
      return 'uuid'
    case OID_DATE:
      return 'date'
    case OID_TIMESTAMP:
      return 'datetime'
    case OID_TIMESTAMPTZ:
      return 'timestamptz'
    default:
      return undefined
  }
}

function toInteger(text: string): number | bigint {
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : BigInt(text)
}

function convertRow(dialect: Dialect, fields: readonly Pg.FieldDef[], row: Record<string, unknown>, json: 'text' | 'object'): Row {
  const out: Record<string, DbValue> = Object.create(null)
  for (const field of fields) {
    const raw = row[field.name]
    if (raw === null || raw === undefined) out[field.name] = null
    else if (field.dataTypeID === OID_INT8 && typeof raw === 'string') out[field.name] = toInteger(raw)
    // `json: 'object'` returns the parsed value; the cast is the one place a JSON value leaves the DbValue union (see JsonValue).
    else if (json === 'object' && (field.dataTypeID === OID_JSON || field.dataTypeID === OID_JSONB)) out[field.name] = parseJsonColumn(raw) as DbValue
    else out[field.name] = dialect.fromDriver(raw, columnTypeOf(field.dataTypeID))
  }
  return out
}

function toResult(dialect: Dialect, raw: Pg.QueryResult, json: 'text' | 'object'): QueryResult {
  // A simple-protocol query with several statements returns one result per statement; the last one wins.
  const result = (Array.isArray(raw) ? (raw.at(-1) as Pg.QueryResult | undefined) : raw) ?? { rows: [], fields: [], command: '', rowCount: 0, oid: 0 }
  const rows = result.rows.map((row) => convertRow(dialect, result.fields, row as Record<string, unknown>, json))
  return { rows, rowCount: WRITE_COMMANDS.has(result.command) ? (result.rowCount ?? 0) : 0, insertId: undefined }
}

/** Replaces a bound string quoted inside an engine message (e.g. `invalid input syntax … "abc"`). */
function redact(message: string, bindings: readonly DbValue[]): string {
  let out = message
  for (const binding of bindings) {
    if (typeof binding !== 'string' || binding.length === 0) continue
    out = out.split(`"${binding}"`).join('"?"').split(`'${binding}'`).join("'?'")
  }
  return out
}

function scrub(context: Context, message: string): string {
  let out = message
  for (const secret of context.secrets) if (secret.length > 0) out = out.split(secret).join('***')
  return out
}

function connectionError(context: Context, error: unknown): FactoriaError {
  const reason = error instanceof Error ? error.message : String(error)
  const engineCode = (error as { code?: unknown } | null)?.code
  return new FactoriaError('FCT_E070', `Could not connect to PostgreSQL at ${context.target}: ${scrub(context, reason)}`, {
    cause: error,
    meta: { driver: 'postgres', ...(typeof engineCode === 'string' ? { engineCode } : {}) },
  })
}

/** FCT_E122: the server kept refusing new connections after every retry. */
function unavailableError(context: Context, error: unknown, attempts: number): FactoriaError {
  const reason = error instanceof Error ? error.message : String(error)
  const engineCode = (error as { code?: unknown } | null)?.code
  return new FactoriaError('FCT_E122', `PostgreSQL at ${context.target} refused new connections after ${attempts} attempt(s): ${scrub(context, reason)}`, {
    cause: error,
    meta: { driver: 'postgres', attempts, ...(typeof engineCode === 'string' ? { engineCode } : {}) },
  })
}

function isConnectionFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && SQLSTATE.test(code)) {
    const sqlClass = code.slice(0, 2)
    return sqlClass === '08' || sqlClass === '28' || sqlClass === '3D' || code === '53300' || code === '57P01' || code === '57P02' || code === '57P03'
  }
  if (typeof code === 'string') return true // node socket errors: ECONNREFUSED, ETIMEDOUT, …
  return error instanceof Error && CONNECTION_FAILURE.test(error.message)
}

function queryError(context: Context, error: unknown, bindings: readonly DbValue[]): FactoriaError {
  if (error instanceof FactoriaError) return error
  if (isConnectionFailure(error)) return connectionError(context, error)
  const raw = error as { code?: unknown; constraint?: unknown; table?: unknown; column?: unknown; message?: unknown }
  const message = redact(typeof raw?.message === 'string' ? raw.message : String(error), bindings)
  const meta: Record<string, unknown> = { driver: 'postgres' }
  if (typeof raw?.code === 'string') meta.engineCode = raw.code
  if (typeof raw?.constraint === 'string') meta.constraint = raw.constraint
  if (typeof raw?.table === 'string') meta.table = raw.table
  if (typeof raw?.column === 'string') meta.column = raw.column
  // 55P03 is what NOWAIT raises (and what lock_timeout raises too).
  if (isRowLockRefusal(raw)) return new FactoriaError('FCT_E165', scrub(context, message), { cause: error, meta })
  return new FactoriaError('FCT_E071', scrub(context, message), { cause: error, meta })
}

/** Asks the server to cancel the query running on `client`'s backend, from a separate short-lived connection. */
async function cancelBackend(context: Context, client: Pg.PoolClient): Promise<void> {
  const pid = (client as unknown as { processID?: unknown }).processID
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid)) return
  const canceller = new context.pg.Client(context.clientConfig)
  try {
    await canceller.connect()
    await canceller.query('select pg_cancel_backend($1)', [pid])
  } catch {
    // Best effort: the query ends on its own if the cancel could not be delivered.
  } finally {
    await canceller.end().catch(() => undefined)
  }
}

async function execute(context: Context, client: Pg.PoolClient, sql: string, bindings: readonly DbValue[], signal: AbortSignal | undefined): Promise<Pg.QueryResult> {
  signal?.throwIfAborted()
  let finished = false
  const onAbort = (): void => {
    if (!finished) void cancelBackend(context, client)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const values = bindings.map((value) => context.dialect.toDriver(value))
    const result = await (values.length > 0 ? client.query({ text: sql, values }) : client.query(sql))
    if (signal?.aborted === true) throw signal.reason
    return result
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason
    throw queryError(context, error, bindings)
  } finally {
    finished = true
    signal?.removeEventListener('abort', onAbort)
  }
}

async function* streamRows(context: Context, acquire: () => Promise<Lease>, sql: string, bindings: readonly DbValue[], signal: AbortSignal | undefined): AsyncGenerator<Row> {
  signal?.throwIfAborted()
  const lease = await acquire()
  const cursor = context.dialect.quoteIdentifier(`fct_cursor_${++context.counter}`)
  let failed = false
  let declared = false
  try {
    if (!lease.inTransaction) await execute(context, lease.client, 'BEGIN', [], undefined)
    await execute(context, lease.client, `DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`, bindings, signal)
    declared = true
    for (;;) {
      const batch = await execute(context, lease.client, `FETCH 100 FROM ${cursor}`, [], signal)
      for (const row of batch.rows) yield convertRow(context.dialect, batch.fields, row as Record<string, unknown>, context.json)
      if (batch.rows.length < 100) break
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      if (!lease.inTransaction) await lease.client.query(failed ? 'ROLLBACK' : 'COMMIT')
      else if (declared && !failed) await lease.client.query(`CLOSE ${cursor}`)
    } catch {
      failed = true
    }
    lease.release(failed)
  }
}

function makeQueryable(context: Context, guard: () => void, acquire: () => Promise<Lease>): Queryable {
  return {
    dialect: context.dialect,
    async query<R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions): Promise<QueryResult<R>> {
      guard()
      options?.signal?.throwIfAborted()
      const lease = await acquire()
      let failed = false
      try {
        return toResult(context.dialect, await execute(context, lease.client, sql, bindings, options?.signal), context.json) as QueryResult<R>
      } catch (error) {
        failed = error instanceof FactoriaError && error.code === 'FCT_E070'
        throw error
      } finally {
        lease.release(failed)
      }
    },
    stream<R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions): AsyncIterable<R> {
      guard()
      return streamRows(context, acquire, sql, bindings, options?.signal) as AsyncIterable<R>
    },
  }
}

interface Finisher {
  readonly commit: readonly string[]
  readonly rollback: readonly string[]
  /** Runs once the transaction ended; `failed` when a statement of the end sequence failed. */
  done(failed: boolean): void
}

function makeTransaction(context: Context, client: Pg.PoolClient, finisher: Finisher): DriverTransaction {
  let finished = false
  const guard = (): void => {
    if (finished) throw new FactoriaError('FCT_E076', 'The transaction was already committed or rolled back.', { meta: { driver: 'postgres' } })
  }
  const queryable = makeQueryable(context, guard, () => Promise.resolve({ client, inTransaction: true, release: () => undefined }))

  const finish = async (statements: readonly string[]): Promise<void> => {
    guard()
    finished = true
    let failed = false
    try {
      for (const statement of statements) await execute(context, client, statement, [], undefined)
    } catch (error) {
      failed = true
      throw error
    } finally {
      finisher.done(failed)
    }
  }

  return {
    dialect: context.dialect,
    query: queryable.query,
    stream: queryable.stream,
    commit: () => finish(finisher.commit),
    rollback: () => finish(finisher.rollback),
    async savepoint(): Promise<DriverTransaction> {
      guard()
      const name = context.dialect.quoteIdentifier(`fct_sp_${++context.counter}`)
      await execute(context, client, `SAVEPOINT ${name}`, [], undefined)
      return makeTransaction(context, client, {
        commit: [`RELEASE SAVEPOINT ${name}`],
        rollback: [`ROLLBACK TO SAVEPOINT ${name}`, `RELEASE SAVEPOINT ${name}`],
        done: () => undefined,
      })
    },
  }
}

function describeTarget(options: PostgresOptions): { target: string; secrets: string[] } {
  const secrets: string[] = []
  let host = options.host
  let port = options.port
  let database = options.database
  if (options.password !== undefined) secrets.push(options.password)
  if (options.url !== undefined) {
    try {
      const url = new URL(options.url)
      host ??= url.hostname
      if (port === undefined && url.port !== '') port = Number(url.port)
      database ??= decodeURIComponent(url.pathname.replace(/^\//, ''))
      if (url.password !== '') secrets.push(url.password, decodeURIComponent(url.password))
    } catch {
      // An unparsable URL is reported by pg itself; its text may hold the password, so it is not echoed.
    }
  }
  const name = `${host ?? 'localhost'}${port === undefined ? '' : `:${port}`}/${database ?? ''}`
  return { target: name, secrets }
}

async function loadPg(): Promise<PgModule> {
  try {
    const mod = (await import('pg')) as PgModule & { default?: PgModule }
    return typeof mod.Pool === 'function' ? mod : (mod.default as PgModule)
  } catch (error) {
    throw new FactoriaError('FCT_E070', 'The "pg" package is required for the PostgreSQL driver. Install it: pnpm add pg', { cause: error, meta: { driver: 'postgres' } })
  }
}

export const postgresDriver: DatabaseDriver<PostgresOptions> = {
  name: 'postgres',
  dialect: postgresDialect,
  async connect(options: PostgresOptions): Promise<DriverConnection> {
    const sessionStatements = compilePostgresSessionStatements(options.session)
    const pg = await loadPg()
    const retry = resolveConnectRetry(options.connectRetry, 'postgres')
    const dialect = postgresDialect
    // Text for the types the dialect converts itself; everything else keeps pg's default parsers.
    const numberNumeric = options.numeric === 'number'
    const types: Pg.CustomTypesConfig = {
      getTypeParser: ((oid: number, format?: 'text' | 'binary') => {
        if (numberNumeric && oid === OID_NUMERIC) return (value: string) => Number(value)
        return TEXT_OIDS.has(oid) ? (value: string) => value : pg.types.getTypeParser(oid, format)
      }) as typeof pg.types.getTypeParser,
    }
    const clientConfig: Pg.ClientConfig = {
      ...(options.url === undefined ? {} : { connectionString: options.url }),
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.user === undefined ? {} : { user: options.user }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(options.database === undefined ? {} : { database: options.database }),
      ...(options.ssl === undefined ? {} : { ssl: options.ssl }),
      connectionTimeoutMillis: 10_000,
      types,
    }
    const pool = new pg.Pool({ ...clientConfig, max: options.pool?.max ?? 10 })
    const { target, secrets } = describeTarget(options)
    const context: Context = { pg, pool, clientConfig, dialect, target, secrets, json: options.json ?? 'text', counter: 0 }

    // Idle clients that the server drops must not crash the process; the next checkout reconnects.
    pool.on('error', () => undefined)
    const pending = new WeakMap<Pg.PoolClient, Promise<void>>()
    pool.on('connect', (client) => {
      const setup = (async () => {
        await client.query("SET TIME ZONE 'UTC'")
        for (const statement of sessionStatements) await client.query(statement)
      })()
      setup.catch(() => undefined)
      pending.set(client, setup)
    })

    // Only the checkout is retried: a refused startup never ran a statement, and pg-pool discards the failed client.
    const checkout = async (): Promise<Pg.PoolClient> => {
      try {
        const client = await withConnectRetry(retry, () => pool.connect(), (cause, attempts) => unavailableError(context, cause, attempts))
        const setup = pending.get(client)
        if (setup !== undefined) {
          pending.delete(client)
          try {
            await setup
          } catch (error) {
            client.release(true)
            throw error
          }
        }
        return client
      } catch (error) {
        throw error instanceof FactoriaError ? error : connectionError(context, error)
      }
    }

    // Fail fast with FCT_E070 (or FCT_E122) instead of on the first query.
    try {
      const probe = await checkout()
      probe.release()
    } catch (error) {
      await pool.end().catch(() => undefined)
      throw error
    }

    const queryable = makeQueryable(
      context,
      () => undefined,
      async () => {
        const client = await checkout()
        return { client, inTransaction: false, release: (failed) => client.release(failed) }
      },
    )

    return {
      dialect,
      query: queryable.query,
      stream: queryable.stream,
      async begin(): Promise<DriverTransaction> {
        const client = await checkout()
        try {
          await execute(context, client, 'BEGIN', [], undefined)
        } catch (error) {
          client.release(true)
          throw error
        }
        return makeTransaction(context, client, { commit: ['COMMIT'], rollback: ['ROLLBACK'], done: (failed) => client.release(failed) })
      },
      async close(closeOptions?: { readonly timeout?: number }): Promise<void> {
        const timeout = closeOptions?.timeout
        if (timeout === undefined) {
          await pool.end()
          return
        }
        let timer: NodeJS.Timeout | undefined
        const expired = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeout)
          timer.unref()
        })
        try {
          await Promise.race([pool.end(), expired])
        } finally {
          clearTimeout(timer)
        }
      },
    }
  },
}
