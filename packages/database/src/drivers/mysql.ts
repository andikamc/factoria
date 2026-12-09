/**
 * MySQL driver, also used for MariaDB servers (ADR 0012). `mysql2/promise` is imported dynamically inside `connect()` so that an
 * app that never uses MySQL never loads it.
 *
 * Engine specifics handled here:
 * - Values with bindings run as server-side prepared statements (`execute`), never interpolated client-side.
 *   Statements without bindings use the text protocol, because `SAVEPOINT`, `SET` and friends cannot be prepared.
 * - `dateStrings`, `bigNumberStrings` and `jsonStrings` keep dates, big integers and JSON as text so the dialect
 *   converts them (Temporal, number|bigint, JSON text). `multipleStatements` is off (injection hardening).
 * - The session runs in UTC (`time_zone = '+00:00'`) unless `timezone` says otherwise; `'server'` keeps the
 *   server's own zone. TIMESTAMP values are converted in whatever zone the session actually uses.
 * - `insertId` comes from the `ResultSetHeader`; there is no RETURNING.
 * - Cancellation runs `KILL QUERY <threadId>` from a short-lived second connection.
 * - Savepoints use unique `fct_sp_<n>` names; a finished transaction throws FCT_E076.
 */
import type { Readable } from 'node:stream'
import { FactoriaError } from '@factoria-js/core'
import type * as Mysql from 'mysql2/promise'
import type { ColumnType, DatabaseDriver, DbValue, Dialect, DriverConnection, DriverTransaction, QueryOptions, QueryResult, Queryable, Row } from '../contracts.ts'
import { isRowLockRefusal, invalidIdentifier, parseJsonColumn } from '../dialects/base.ts'
import { mysqlDialect, mysqlDialectFor } from '../dialects/mysql.ts'
import { resolveConnectRetry, withConnectRetry } from '../retry.ts'
import type { ConnectRetry } from '../retry.ts'

export interface MysqlOptions {
  readonly url?: string
  readonly host?: string
  readonly port?: number
  readonly user?: string
  readonly password?: string
  readonly database?: string
  readonly ssl?: boolean | Readonly<Record<string, unknown>>
  readonly pool?: { readonly max?: number }
  /**
   * How DECIMAL columns and `SUM()` / `AVG()` results come back. Default `'string'`, which keeps every digit. `'number'`
   * returns JavaScript numbers, which lose precision above 15 significant digits; use it only when the values stay small.
   * Equivalent to `driverOptions.decimalNumbers`; giving both with different values throws FCT_E070.
   */
  readonly decimal?: 'string' | 'number'
  /**
   * How JSON columns come back. Default `'text'`, the JSON text as stored. `'object'` returns the parsed value; text that is
   * not valid JSON stays text. A JSON column's value is then a `JsonValue`, not a `DbValue`: read it with `rowOf(row).json()`.
   */
  readonly json?: 'text' | 'object'
  /**
   * Session time zone, set on every new connection. Default `'+00:00'` (UTC), so TIMESTAMP text is
   * unambiguous. An offset such as `'+07:00'` or a named zone the server knows (`'Asia/Jakarta'`, needs the
   * server's time-zone tables) runs every session in that zone. `'server'` sends nothing and keeps the
   * server's own `time_zone`, for databases whose queries rely on `NOW()`, `CURDATE()` or TIMESTAMP columns
   * in local time. TIMESTAMP values are always read and written as instants in the chosen zone.
   */
  readonly timezone?: string
  /**
   * Session variables applied on every new pooled connection via `SET SESSION name = ?`.
   * Names must be plain identifiers (`FCT_E075` otherwise); values are always bound.
   */
  readonly session?: Readonly<Record<string, string | number | boolean>>
  /**
   * Extra `mysql2` connection options, passed through as is (for example `charset`, `flags`, `connectAttributes`).
   * The options this driver relies on to convert values are not overridable: `dateStrings`, `supportBigNumbers`,
   * `bigNumberStrings`, `jsonStrings`, `timezone` (use the option above), and `multipleStatements` stays off.
   */
  readonly driverOptions?: Readonly<Record<string, unknown>>
  /**
   * Retries opening a connection when the server refuses it for lack of slots (ER_CON_COUNT_ERROR 1040,
   * ER_TOO_MANY_USER_CONNECTIONS 1203, ER_USER_LIMIT_REACHED 1226) or the connect times out, with jittered
   * backoff. Only connection acquisition is retried, never a query. When retries run out: FCT_E122.
   * Default `{ attempts: 5, maxMs: 2000 }`; `false` fails on the first refusal with FCT_E070.
   */
  readonly connectRetry?: ConnectRetry
}

/** One compiled MySQL session setting statement and its single bound value. */
export interface MysqlSessionStatement {
  readonly sql: string
  readonly bindings: readonly [string | number | boolean]
}

/**
 * Compiles `mysql({ session })` entries into `SET SESSION name = ?` statements with bound values,
 * validating names as plain identifiers (`FCT_E075`).
 */
export function compileMysqlSessionStatements(session: Readonly<Record<string, string | number | boolean>> | undefined): MysqlSessionStatement[] {
  if (session === undefined) return []
  const statements: MysqlSessionStatement[] = []
  for (const [name, value] of Object.entries(session)) {
    if (name === '*' || name.includes('.')) throw invalidIdentifier(name)
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new FactoriaError('FCT_E075', `Session setting "${name}" must be a string, number or boolean.`)
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new FactoriaError('FCT_E075', `Session setting "${name}" must be a finite number.`)
    }
    statements.push({ sql: `SET SESSION ${mysqlDialect.quoteIdentifier(name)} = ?`, bindings: [value] })
  }
  return statements
}

const RESERVED_DRIVER_OPTIONS: ReadonlySet<string> = new Set([
  'host', 'port', 'user', 'password', 'database', 'ssl', 'uri',
  'dateStrings', 'supportBigNumbers', 'bigNumberStrings', 'jsonStrings', 'timezone', 'multipleStatements',
])

/** `+07:00`, `-03:30`, `Z`, or a zone name such as `Asia/Jakarta`; anything else could break out of `SET time_zone = '…'`. */
const TIME_ZONE = /^(?:[+-](?:0\d|1[0-4]):[0-5]\d|Z|[A-Za-z][A-Za-z0-9_+/-]{0,63})$/

type MysqlModule = typeof Mysql

// mysql2 column type codes (lib/constants/types).
const T_TINY = 1
const T_TIMESTAMP = 7
const T_LONGLONG = 8
const T_DATE = 10
const T_DATETIME = 12
const T_JSON = 245
const T_TINY_BLOB = 249
const T_BLOB = 252
const T_VAR_STRING = 253
const T_STRING = 254
const CHARSET_BINARY = 63

const CONNECTION_ERRORS: ReadonlySet<string> = new Set([
  'ER_ACCESS_DENIED_ERROR',
  'ER_ACCESS_DENIED_NO_PASSWORD_ERROR',
  'ER_DBACCESS_DENIED_ERROR',
  'ER_BAD_DB_ERROR',
  'ER_CON_COUNT_ERROR',
  'ER_HOST_NOT_PRIVILEGED',
  'ER_SERVER_SHUTDOWN',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
])
/** Node socket errors: ECONNREFUSED, ETIMEDOUT, ENOTFOUND, … (mysql2 engine codes always contain `_`). */
const SOCKET_ERROR = /^E[A-Z]+$/

interface FieldInfo {
  readonly name: string
  readonly columnType?: number
  readonly columnLength?: number
  readonly characterSet?: number
}

interface Context {
  readonly mysql: MysqlModule
  /** The dialect with value conversion for this connection's session time zone. */
  readonly dialect: Dialect
  readonly connectionOptions: Mysql.ConnectionOptions
  readonly target: string
  readonly secrets: readonly string[]
  /** `json` option: `'object'` parses JSON columns. */
  readonly json: 'text' | 'object'
  counter: number
}

interface Lease {
  readonly connection: Mysql.PoolConnection
  readonly inTransaction: boolean
  /** `failed` destroys the connection instead of returning it to the pool. */
  release(failed: boolean): void
}

/** The callback-API connection under a promise connection; only what streaming needs. */
interface CoreConnection {
  execute(sql: string, values: readonly unknown[]): { stream(): Readable }
  query(sql: string): { stream(): Readable }
}

function columnTypeOf(field: FieldInfo): ColumnType | undefined {
  switch (field.columnType) {
    case T_TINY:
      return field.columnLength === 1 ? 'boolean' : undefined
    case T_LONGLONG:
      return 'bigInteger'
    case T_DATE:
      return 'date'
    case T_DATETIME:
      return 'datetime'
    // TIMESTAMP is MySQL's only zone-aware type (stored as UTC): it maps to Temporal.Instant.
    case T_TIMESTAMP:
      return 'timestamptz'
    case T_JSON:
      return 'json'
    case T_TINY_BLOB:
    case 250:
    case 251:
    case T_BLOB:
    case T_VAR_STRING:
    case T_STRING:
      return field.characterSet === CHARSET_BINARY ? 'binary' : undefined
    default:
      return undefined
  }
}

function toInteger(value: string | number | bigint): number | bigint {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return value
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : BigInt(value)
}

function convertRow(dialect: Dialect, fields: readonly FieldInfo[], row: Record<string, unknown>, json: 'text' | 'object'): Row {
  const out: Record<string, DbValue> = Object.create(null)
  for (const field of fields) {
    const raw = row[field.name]
    if (raw === null || raw === undefined) {
      out[field.name] = null
      continue
    }
    const type = columnTypeOf(field)
    let value: DbValue
    if (field.columnType === T_LONGLONG && (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'bigint')) value = toInteger(raw)
    // `json: 'object'` returns the parsed value; the cast is the one place a JSON value leaves the DbValue union (see JsonValue).
    else if (json === 'object' && type === 'json') value = parseJsonColumn(raw) as DbValue
    else value = dialect.fromDriver(raw, type)
    // Buffer is a Uint8Array subclass; hand callers a plain Uint8Array so equality and serialization are uniform.
    out[field.name] = value instanceof Uint8Array && Object.getPrototypeOf(value) !== Uint8Array.prototype ? new Uint8Array(value) : value
  }
  return out
}

/** What `mysql2` accepts as a bind parameter after the dialect conversion. */
type Bound = string | number | boolean | bigint | Buffer | null

function bind(dialect: Dialect, bindings: readonly DbValue[]): Bound[] {
  return bindings.map((binding) => {
    const value = dialect.toDriver(binding)
    // A Buffer is sent as BLOB; a bare Uint8Array would be sent as a character string.
    return (value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value) as Bound
  })
}

function redact(message: string, bindings: readonly DbValue[]): string {
  let out = message
  for (const binding of bindings) {
    if (typeof binding !== 'string' && typeof binding !== 'number' && typeof binding !== 'bigint') continue
    const text = String(binding)
    if (text.length === 0) continue
    out = out.split(`'${text}'`).join("'?'").split(`"${text}"`).join('"?"')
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
  return new FactoriaError('FCT_E070', `Could not connect to MySQL at ${context.target}: ${scrub(context, reason)}`, {
    cause: error,
    meta: { driver: 'mysql', ...(typeof engineCode === 'string' ? { engineCode } : {}) },
  })
}

/** FCT_E122: the server kept refusing new connections after every retry. */
function unavailableError(target: string, secrets: readonly string[], error: unknown, attempts: number): FactoriaError {
  let reason = error instanceof Error ? error.message : String(error)
  for (const secret of secrets) if (secret.length > 0) reason = reason.split(secret).join('***')
  const engineCode = (error as { code?: unknown } | null)?.code
  return new FactoriaError('FCT_E122', `MySQL at ${target} refused new connections after ${attempts} attempt(s): ${reason}`, {
    cause: error,
    meta: { driver: 'mysql', attempts, ...(typeof engineCode === 'string' ? { engineCode } : {}) },
  })
}

function isConnectionFailure(error: unknown): boolean {
  const raw = error as { code?: unknown; fatal?: unknown } | null
  if (typeof raw?.code === 'string' && (CONNECTION_ERRORS.has(raw.code) || SOCKET_ERROR.test(raw.code))) return true
  return raw?.fatal === true
}

function queryError(context: Context, error: unknown, bindings: readonly DbValue[]): FactoriaError {
  if (error instanceof FactoriaError) return error
  if (isConnectionFailure(error)) return connectionError(context, error)
  const raw = error as { code?: unknown; errno?: unknown; sqlState?: unknown; sqlMessage?: unknown; message?: unknown }
  const text = typeof raw?.sqlMessage === 'string' ? raw.sqlMessage : typeof raw?.message === 'string' ? raw.message : String(error)
  const meta: Record<string, unknown> = { driver: 'mysql' }
  if (typeof raw?.code === 'string') meta.engineCode = raw.code
  if (typeof raw?.errno === 'number') meta.errno = raw.errno
  if (typeof raw?.sqlState === 'string') meta.sqlState = raw.sqlState
  // Duplicate-key messages name the index: "Duplicate entry '…' for key 'table.index'".
  const key = /for key '([^']+)'/.exec(text)
  if (key?.[1] !== undefined) meta.constraint = key[1]
  // ER_LOCK_NOWAIT (3572) is raised when a row lock taken with NOWAIT is already held.
  if (isRowLockRefusal(raw)) return new FactoriaError('FCT_E165', scrub(context, redact(text, bindings)), { cause: error, meta })
  return new FactoriaError('FCT_E071', scrub(context, redact(text, bindings)), { cause: error, meta })
}

async function cancelThread(context: Context, connection: Mysql.PoolConnection): Promise<void> {
  const threadId = connection.threadId
  if (!Number.isSafeInteger(threadId) || threadId <= 0) return
  let canceller: Mysql.Connection | undefined
  try {
    canceller = await context.mysql.createConnection(context.connectionOptions)
    await canceller.query(`KILL QUERY ${threadId}`) // integer validated above; KILL cannot take a placeholder
  } catch {
    // Best effort: the query ends on its own if the kill could not be delivered.
  } finally {
    await canceller?.end().catch(() => undefined)
  }
}

async function execute(
  context: Context,
  connection: Mysql.PoolConnection,
  sql: string,
  bindings: readonly DbValue[],
  signal: AbortSignal | undefined,
): Promise<QueryResult> {
  signal?.throwIfAborted()
  let finished = false
  const onAbort = (): void => {
    if (!finished) void cancelThread(context, connection)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const [raw, rawFields] = bindings.length > 0 ? await connection.execute(sql, bind(context.dialect, bindings)) : await connection.query(sql)
    if (signal?.aborted === true) throw signal.reason
    if (Array.isArray(raw)) {
      // A multi-result reply (CALL) is not supported by the contract; a plain SELECT is rows + fields.
      const fields = (rawFields ?? []) as unknown as readonly FieldInfo[]
      const rows = (raw as unknown as Record<string, unknown>[]).map((row) => convertRow(context.dialect, fields, row, context.json))
      return { rows, rowCount: 0, insertId: undefined }
    }
    const header = raw as Mysql.ResultSetHeader
    const insertId: unknown = header.insertId
    const hasId = typeof insertId === 'string' ? insertId !== '0' : typeof insertId === 'number' ? insertId > 0 : false
    return { rows: [], rowCount: header.affectedRows ?? 0, insertId: hasId ? toInteger(insertId as string | number) : undefined }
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
  // A half-read result set leaves the connection unusable, so anything but a clean finish discards it.
  let clean = false
  let stream: Readable | undefined
  const onAbort = (): void => {
    void cancelThread(context, lease.connection)
    stream?.destroy(signal?.reason as Error)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const core = (lease.connection as unknown as { connection: CoreConnection }).connection
    stream = bindings.length > 0 ? core.execute(sql, bind(context.dialect, bindings)).stream() : core.query(sql).stream()
    let fields: readonly FieldInfo[] = []
    stream.on('fields', (received: readonly FieldInfo[]) => {
      fields = received
    })
    for await (const row of stream) yield convertRow(context.dialect, fields, row as Record<string, unknown>, context.json)
    clean = true
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason
    throw queryError(context, error, bindings)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    stream?.destroy()
    lease.release(!clean)
  }
}

/** Returns a connection to the pool, or destroys it when it may be in an unknown state. */
function release(connection: Mysql.PoolConnection, failed: boolean): void {
  if (failed) connection.destroy()
  else connection.release()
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
        return (await execute(context, lease.connection, sql, bindings, options?.signal)) as QueryResult<R>
      } catch (error) {
        // A cancelled or dropped connection is not reusable.
        failed = options?.signal?.aborted === true || (error instanceof FactoriaError && error.code === 'FCT_E070')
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

function makeTransaction(context: Context, connection: Mysql.PoolConnection, finisher: Finisher): DriverTransaction {
  let finished = false
  const guard = (): void => {
    if (finished) throw new FactoriaError('FCT_E076', 'The transaction was already committed or rolled back.', { meta: { driver: 'mysql' } })
  }
  const queryable = makeQueryable(context, guard, () => Promise.resolve({ connection, inTransaction: true, release: () => undefined }))

  const finish = async (statements: readonly string[]): Promise<void> => {
    guard()
    finished = true
    let failed = false
    try {
      for (const statement of statements) await execute(context, connection, statement, [], undefined)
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
      await execute(context, connection, `SAVEPOINT ${name}`, [], undefined)
      return makeTransaction(context, connection, {
        commit: [`RELEASE SAVEPOINT ${name}`],
        rollback: [`ROLLBACK TO SAVEPOINT ${name}`, `RELEASE SAVEPOINT ${name}`],
        done: () => undefined,
      })
    },
  }
}

interface Resolved {
  readonly connection: Mysql.ConnectionOptions
  readonly target: string
  readonly secrets: string[]
}

function resolveOptions(options: MysqlOptions): Resolved {
  const secrets: string[] = []
  let host = options.host
  let port = options.port
  let user = options.user
  let password = options.password
  let database = options.database
  if (options.url !== undefined) {
    try {
      const url = new URL(options.url)
      host ??= url.hostname
      if (port === undefined && url.port !== '') port = Number(url.port)
      user ??= url.username === '' ? undefined : decodeURIComponent(url.username)
      password ??= url.password === '' ? undefined : decodeURIComponent(url.password)
      database ??= url.pathname === '/' || url.pathname === '' ? undefined : decodeURIComponent(url.pathname.slice(1))
    } catch {
      // The URL text may hold the password, so it is not echoed.
      throw new FactoriaError('FCT_E070', 'The MySQL connection URL is not valid.', { meta: { driver: 'mysql' } })
    }
  }
  if (password !== undefined) secrets.push(password)
  const extra = options.driverOptions ?? {}
  for (const key of Object.keys(extra)) {
    if (RESERVED_DRIVER_OPTIONS.has(key)) {
      throw new FactoriaError('FCT_E070', `mysql() driverOptions.${key} cannot be set: ${key === 'timezone' ? 'use the timezone option' : 'the driver sets it to convert values safely, or it has its own option'}.`, { meta: { driver: 'mysql' } })
    }
  }
  const extraDecimal = extra.decimalNumbers as boolean | undefined
  const decimalNumbers = options.decimal === undefined ? extraDecimal : options.decimal === 'number'
  if (options.decimal !== undefined && extraDecimal !== undefined && extraDecimal !== (options.decimal === 'number')) {
    throw new FactoriaError('FCT_E070', `mysql() decimal "${options.decimal}" conflicts with driverOptions.decimalNumbers=${String(extraDecimal)}; set only one.`, { meta: { driver: 'mysql' } })
  }
  const connection: Mysql.ConnectionOptions = {
    ...(extra as Mysql.ConnectionOptions),
    ...(decimalNumbers === undefined ? {} : { decimalNumbers }),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(user === undefined ? {} : { user }),
    ...(password === undefined ? {} : { password }),
    ...(database === undefined ? {} : { database }),
    ...(options.ssl === undefined ? {} : { ssl: options.ssl === true ? {} : (options.ssl as Mysql.SslOptions) }),
    connectTimeout: 10_000,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    jsonStrings: true,
    timezone: 'Z',
    multipleStatements: false,
  }
  return { connection, target: `${host ?? 'localhost'}${port === undefined ? '' : `:${port}`}/${database ?? ''}`, secrets }
}

/**
 * The Temporal zone for what MySQL reports: `@@session.time_zone` is an offset (`+07:00`), a zone name, or
 * `SYSTEM`, in which case `@@system_time_zone` names it (an abbreviation such as `WIB` or `UTC` that Temporal may
 * not know). An unknown zone fails loudly instead of silently converting TIMESTAMP values by the wrong offset.
 */
export function temporalZone(session: string, system: string): string {
  const zone = session.toUpperCase() === 'SYSTEM' ? system : session
  if (zone === '+00:00' || zone === '-00:00' || zone.toUpperCase() === 'UTC' || zone === 'Z') return 'UTC'
  try {
    return Temporal.Now.zonedDateTimeISO(zone).timeZoneId
  } catch {
    throw new FactoriaError(
      'FCT_E070',
      `MySQL reports the session time zone "${zone}", which is not an offset or an IANA zone name, so TIMESTAMP values cannot be converted. Set mysql({ timezone: '+07:00' }) (or the zone's offset) instead of "server".`,
      { meta: { driver: 'mysql' } },
    )
  }
}

async function loadMysql(): Promise<MysqlModule> {
  try {
    const mod = (await import('mysql2/promise')) as MysqlModule & { default?: MysqlModule }
    return typeof mod.createPool === 'function' ? mod : (mod.default as MysqlModule)
  } catch (error) {
    throw new FactoriaError('FCT_E070', 'The "mysql2" package is required for the MySQL driver. Install it: pnpm add mysql2', { cause: error, meta: { driver: 'mysql' } })
  }
}

export const mysqlDriver: DatabaseDriver<MysqlOptions> = {
  name: 'mysql',
  dialect: mysqlDialect,
  async connect(options: MysqlOptions): Promise<DriverConnection> {
    const sessionStatements = compileMysqlSessionStatements(options.session)
    const mysql = await loadMysql()
    const requested = options.timezone ?? '+00:00'
    if (requested !== 'server' && !TIME_ZONE.test(requested)) {
      throw new FactoriaError('FCT_E070', `mysql() timezone "${requested}" is not an offset (+07:00), Z, a zone name (Asia/Jakarta) or "server".`, { meta: { driver: 'mysql' } })
    }
    const resolved = resolveOptions(options)
    const retry = resolveConnectRetry(options.connectRetry, 'mysql')
    const pool = mysql.createPool({ ...resolved.connection, connectionLimit: options.pool?.max ?? 10, waitForConnections: true })

    // Every new session gets the chosen time zone and session settings before it is used; "server" leaves the
    // server's own time_zone untouched. The callback API is what the pool emits.
    const pending = new WeakMap<object, Promise<void>>()
    if (requested !== 'server' || sessionStatements.length > 0) {
      const steps: { readonly sql: string; readonly bindings?: readonly [string | number | boolean] }[] = [
        ...(requested === 'server' ? [] : [{ sql: `SET time_zone = '${requested === 'Z' ? '+00:00' : requested}'` }]),
        ...sessionStatements,
      ]
      pool.pool.on('connection', (raw) => {
        const setup = new Promise<void>((resolve, reject) => {
          let index = 0
          const next = (err?: unknown): void => {
            if (err) {
              reject(err)
              return
            }
            if (index >= steps.length) {
              resolve()
              return
            }
            const step = steps[index++]!
            if (step.bindings !== undefined) raw.query(step.sql, [...step.bindings], next)
            else raw.query(step.sql, next)
          }
          next()
        })
        setup.catch(() => undefined)
        pending.set(raw, setup)
      })
    }

    const target = resolved.target
    const unreachable = (error: unknown): FactoriaError =>
      connectionError({ mysql, dialect: mysqlDialect, connectionOptions: resolved.connection, target, secrets: resolved.secrets, json: 'text', counter: 0 }, error)
    // Only the checkout is retried: a refused handshake never ran a statement. mysql2 drops the failed
    // connection from the pool on its 'error' event, so a retry opens a fresh one.
    const checkout = async (): Promise<Mysql.PoolConnection> => {
      try {
        const connection = await withConnectRetry(retry, () => pool.getConnection(), (cause, attempts) => unavailableError(target, resolved.secrets, cause, attempts))
        const core = (connection as unknown as { connection?: object }).connection
        const setup = core === undefined ? undefined : pending.get(core)
        if (setup !== undefined) {
          pending.delete(core!)
          try {
            await setup
          } catch (error) {
            connection.destroy()
            throw error
          }
        }
        return connection
      } catch (error) {
        throw error instanceof FactoriaError ? error : unreachable(error)
      }
    }

    // Fail fast with FCT_E070 instead of on the first query, and learn the session zone the server applies:
    // TIMESTAMP text is wall time in that zone, so values are converted in it.
    let timeZone: string
    try {
      const probe = await checkout()
      try {
        const [rows] = await probe.query('SELECT @@session.time_zone AS tz, @@system_time_zone AS sys')
        const row = (rows as { tz?: unknown; sys?: unknown }[])[0] ?? {}
        timeZone = temporalZone(String(row.tz ?? '+00:00'), String(row.sys ?? 'UTC'))
      } finally {
        release(probe, false)
      }
    } catch (error) {
      await pool.end().catch(() => undefined)
      throw error instanceof FactoriaError ? error : unreachable(error)
    }
    const dialect = timeZone === 'UTC' ? mysqlDialect : mysqlDialectFor(timeZone)
    const context: Context = { mysql, dialect, connectionOptions: resolved.connection, target, secrets: resolved.secrets, json: options.json ?? 'text', counter: 0 }

    const queryable = makeQueryable(
      context,
      () => undefined,
      async () => {
        const connection = await checkout()
        return { connection, inTransaction: false, release: (failed) => release(connection, failed) }
      },
    )

    return {
      dialect,
      query: queryable.query,
      stream: queryable.stream,
      async begin(): Promise<DriverTransaction> {
        const connection = await checkout()
        try {
          await execute(context, connection, 'START TRANSACTION', [], undefined)
        } catch (error) {
          release(connection, true)
          throw error
        }
        return makeTransaction(context, connection, { commit: ['COMMIT'], rollback: ['ROLLBACK'], done: (failed) => release(connection, failed) })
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
