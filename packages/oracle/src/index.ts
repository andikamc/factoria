/**
 * Oracle driver. `oracledb` runs in THIN mode (pure JavaScript, no Instant Client) and is
 * imported inside `connect()`, never at module load.
 *
 * Engine specifics handled here:
 * - Bindings are positional `:1…`. Every connection sets ISO NLS formats and a UTC session time zone, so Temporal
 *   text binds convert implicitly. Date/time columns are rebuilt from the exact wire components (see date-parts.ts),
 *   because thin mode's own `Date` keeps milliseconds only.
 * - NUMBER is fetched as text: integers become `number | bigint` (every digit kept), others `number`.
 * - Oracle folds unquoted names to upper case; the dialect quotes in upper case and result labels are folded back
 *   to lower case, so `select 1 as x` and `select "ID"` both come back as `x` / `id`.
 * - No RETURNING: after a single-row INSERT the driver reads the generated `id` back by ROWID (`insertId`).
 * - Savepoints `savepoint s` / `rollback to savepoint s` (no release). DDL commits implicitly.
 * - Cancellation calls `connection.break()` and rejects at once with the abort reason. Where the network has no
 *   out-of-band TCP data the server only sees the break once the call ends; the busy connection is kept out of the
 *   pool (and its transaction queue) until the call settles.
 */
import { FactoriaError } from '@factoria-js/core'
import { toInteger } from '@factoria-js/database'
import type { ConnectionConfig, DatabaseDriver, DbValue, DriverConnection, DriverTransaction, QueryOptions, QueryResult, Row } from '@factoria-js/database'
import type * as OracleDb from 'oracledb'
import { DATE_PARTS, installDatePartsHook } from './date-parts.ts'
import type { DateParts } from './date-parts.ts'
import { ORACLE_SESSION_FORMATS, oracleDialect } from './dialect.ts'

export { ORACLE_SESSION_FORMATS, oracleColumnSql, oracleDialect } from './dialect.ts'

export interface OracleOptions {
  readonly host: string
  readonly port?: number
  /** Service name, e.g. `FREEPDB1`. */
  readonly serviceName: string
  readonly user: string
  readonly password: string
  readonly pool?: { readonly max?: number }
}

type OracleModule = typeof OracleDb

interface Context {
  readonly oracledb: OracleModule
  readonly target: string
  readonly secrets: readonly string[]
}

/** ORA- codes that mean the session, not the statement, is gone. */
const CONNECTION_CODES: ReadonlySet<string> = new Set(['ORA-01017', 'ORA-12514', 'ORA-12541', 'ORA-03113', 'ORA-03114', 'ORA-03135', 'ORA-28000'])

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

function redact(message: string, bindings: readonly DbValue[]): string {
  let out = message
  for (const binding of bindings) {
    if (typeof binding !== 'string' && typeof binding !== 'number' && typeof binding !== 'bigint') continue
    const text = String(binding)
    if (text.length >= 4) out = out.split(text).join('?')
  }
  return out
}

function engineCodeOf(error: unknown): string | undefined {
  const raw = error as { code?: unknown; errorNum?: unknown; message?: unknown } | null
  if (typeof raw?.code === 'string') return raw.code
  if (typeof raw?.errorNum === 'number' && raw.errorNum > 0) return `ORA-${String(raw.errorNum).padStart(5, '0')}`
  return undefined
}

function connectionError(context: Context, error: unknown): FactoriaError {
  const reason = error instanceof Error ? error.message : String(error)
  const engineCode = engineCodeOf(error)
  return new FactoriaError('FCT_E070', `Could not connect to Oracle at ${context.target}: ${scrub(context, reason)}`, {
    cause: error,
    meta: { driver: 'oracle', ...(engineCode === undefined ? {} : { engineCode }) },
  })
}

function queryError(context: Context, error: unknown, bindings: readonly DbValue[]): FactoriaError {
  if (error instanceof FactoriaError) return error
  const engineCode = engineCodeOf(error)
  if (engineCode !== undefined && (CONNECTION_CODES.has(engineCode) || engineCode.startsWith('NJS-5') || engineCode === 'NJS-003')) return connectionError(context, error)
  const raw = error as { errorNum?: unknown; offset?: unknown; message?: unknown } | null
  const text = typeof raw?.message === 'string' ? raw.message : String(error)
  const meta: Record<string, unknown> = { driver: 'oracle' }
  if (engineCode !== undefined) meta.engineCode = engineCode
  if (typeof raw?.errorNum === 'number') meta.errno = raw.errorNum
  // "ORA-00001: unique constraint (APP.SYS_C008) violated", "ORA-02291: integrity constraint (APP.FK) violated".
  const constraint = /constraint \(([^)]+)\)/.exec(text)
  if (constraint?.[1] !== undefined) meta.constraint = constraint[1]
  return new FactoriaError('FCT_E071', scrub(context, redact(text, bindings)), { cause: error, meta })
}

// ── values ─────────────────────────────────────────────────────────────────────

interface ColumnMeta {
  readonly label: string
  readonly name: string
  readonly kind: 'date' | 'timestamp' | 'timestamptz' | 'number' | 'boolean' | 'json' | 'other'
}

function bindValues(bindings: readonly DbValue[]): unknown[] {
  return bindings.map((binding) => {
    const value = oracleDialect.toDriver(binding)
    return value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value
  })
}

function kindOf(oracledb: OracleModule, dbType: unknown): ColumnMeta['kind'] {
  if (dbType === oracledb.DB_TYPE_DATE) return 'date'
  if (dbType === oracledb.DB_TYPE_TIMESTAMP) return 'timestamp'
  if (dbType === oracledb.DB_TYPE_TIMESTAMP_TZ || dbType === oracledb.DB_TYPE_TIMESTAMP_LTZ) return 'timestamptz'
  if (dbType === oracledb.DB_TYPE_NUMBER) return 'number'
  if (dbType === oracledb.DB_TYPE_JSON) return 'json'
  return 'other'
}

function columnsOf(oracledb: OracleModule, metaData: readonly OracleDb.Metadata<unknown[]>[] | undefined): ColumnMeta[] {
  return (metaData ?? []).map((column) => ({
    name: column.name,
    // Unquoted (upper-case) labels are folded back to the lower-case names the app wrote; mixed case stays.
    label: column.name === column.name.toUpperCase() ? column.name.toLowerCase() : column.name,
    // `number(1)` is what the schema builder emits for booleans, so it reads back as one.
    kind: column.dbType === oracledb.DB_TYPE_NUMBER && column.precision === 1 && column.scale === 0 ? 'boolean' : kindOf(oracledb, column.dbType),
  }))
}

/** Date/time and NUMBER columns as text: full precision, parsed below. JSON as text, LOBs as values. */
function fetchTypeHandler(oracledb: OracleModule): (metadata: OracleDb.Metadata<unknown[]>) => OracleDb.FetchTypeResponse | undefined {
  return (metadata) => {
    const kind = kindOf(oracledb, metadata.dbType)
    if (kind === 'number' || kind === 'boolean') return { type: oracledb.STRING }
    if (metadata.dbType === oracledb.DB_TYPE_CLOB || metadata.dbType === oracledb.DB_TYPE_NCLOB) return { type: oracledb.STRING }
    if (metadata.dbType === oracledb.DB_TYPE_BLOB) return { type: oracledb.BUFFER }
    return undefined
  }
}

function partsOf(value: Date): DateParts | undefined {
  return (value as Date & { [DATE_PARTS]?: DateParts })[DATE_PARTS]
}

function plainDateTimeOf(parts: DateParts): Temporal.PlainDateTime {
  const n = parts.nanosecond
  return new Temporal.PlainDateTime(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second, Math.floor(n / 1e6), Math.floor(n / 1e3) % 1000, n % 1000)
}

function temporalOf(value: Date, kind: ColumnMeta['kind']): DbValue {
  const parts = partsOf(value)
  if (kind === 'timestamptz') return parts === undefined ? Temporal.Instant.fromEpochMilliseconds(value.getTime()) : plainDateTimeOf(parts).toZonedDateTime('UTC').toInstant()
  // Zone-less DATE/TIMESTAMP: thin mode builds the Date in the process time zone, so its local fields are the wall clock.
  const wall: DateParts = parts ?? { year: value.getFullYear(), month: value.getMonth() + 1, day: value.getDate(), hour: value.getHours(), minute: value.getMinutes(), second: value.getSeconds(), nanosecond: value.getMilliseconds() * 1e6 }
  if (kind === 'date') return new Temporal.PlainDate(wall.year, wall.month, wall.day)
  return plainDateTimeOf(wall)
}

function convert(value: unknown, column: ColumnMeta): DbValue {
  if (value === null || value === undefined) return null
  if (value instanceof Date && (column.kind === 'date' || column.kind === 'timestamp' || column.kind === 'timestamptz')) return temporalOf(value, column.kind)
  if (typeof value === 'string') {
    switch (column.kind) {
      case 'boolean':
        return value !== '0'
      case 'number': {
        if (/^[+-]?\d+$/.test(value)) return toInteger(value)
        return Number(value)
      }
      default:
        return value
    }
  }
  if (column.kind === 'json') return JSON.stringify(value)
  if (Buffer.isBuffer(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
  return oracleDialect.fromDriver(value, column.kind === 'boolean' ? 'boolean' : undefined)
}

function convertRow(columns: readonly ColumnMeta[], raw: readonly unknown[]): Row {
  const out: Record<string, DbValue> = Object.create(null)
  columns.forEach((column, index) => {
    out[column.label] = convert(raw[index], column)
  })
  return out
}

// ── running statements ─────────────────────────────────────────────────────────

const WRITE = /^\s*(insert|update|delete|merge)\b/i
const INSERT_TABLE = /^\s*insert\s+into\s+("[^"]+"|\w+)/i

interface Session {
  readonly connection: OracleDb.Connection
  /** True inside a transaction: statements never auto-commit. */
  readonly inTransaction: boolean
  /** The last call still running on the connection (an aborted call may outlive its rejection). */
  pending?: Promise<unknown>
}

function executeOptions(context: Context, session: Session): OracleDb.ExecuteOptions {
  return { outFormat: context.oracledb.OUT_FORMAT_ARRAY, autoCommit: !session.inTransaction, fetchTypeHandler: fetchTypeHandler(context.oracledb) }
}

async function withBreak<T>(session: Session, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  const call = work()
  session.pending = call.catch(() => undefined)
  if (signal === undefined) return call
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      session.connection.break().catch(() => undefined)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([call, aborted])
  } catch (error) {
    if (isAborted(signal)) throw abortError(signal)
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort!)
    aborted.catch(() => undefined)
  }
}

/** Returns the connection to the pool once its last call settled (an aborted call may still be running). */
function releaseWhenIdle(session: Session): void {
  void (session.pending ?? Promise.resolve()).then(() => session.connection.close().catch(() => undefined))
}

async function run<R extends Row>(context: Context, session: Session, sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions): Promise<QueryResult<R>> {
  const signal = options?.signal
  if (isAborted(signal)) throw abortError(signal!)
  try {
    return await withBreak(session, signal, async () => {
      const result = await session.connection.execute<unknown[]>(sql, bindValues(bindings), executeOptions(context, session))
      const columns = columnsOf(context.oracledb, result.metaData)
      const rows = (result.rows ?? []).map((raw) => convertRow(columns, raw) as R)
      const write = WRITE.test(sql)
      let insertId: number | bigint | undefined
      const table = INSERT_TABLE.exec(sql)?.[1]
      if (table !== undefined && result.lastRowid !== undefined && (result.rowsAffected ?? 0) > 0) {
        // The generated key of the (last) row just inserted, like MySQL's insertId. Tables without an `id` have none.
        const back = await session.connection
          .execute<unknown[]>(`select "ID" from ${table} where rowid = :1`, [result.lastRowid], { ...executeOptions(context, session), autoCommit: false })
          .catch(() => undefined)
        const id = back?.rows?.[0]?.[0]
        if (typeof id === 'string' && /^[+-]?\d+$/.test(id)) insertId = toInteger(id)
        else if (typeof id === 'number') insertId = id
      }
      return { rows, rowCount: write ? (result.rowsAffected ?? 0) : 0, insertId }
    })
  } catch (error) {
    if (isAborted(signal)) throw abortError(signal!)
    throw queryError(context, error, bindings)
  }
}

async function* stream<R extends Row>(context: Context, session: Session, sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions): AsyncIterable<R> {
  const signal = options?.signal
  if (isAborted(signal)) throw abortError(signal!)
  let resultSet: OracleDb.ResultSet<unknown[]> | undefined
  try {
    const result = await withBreak(session, signal, () => session.connection.execute<unknown[]>(sql, bindValues(bindings), { ...executeOptions(context, session), resultSet: true }))
    resultSet = result.resultSet
    const columns = columnsOf(context.oracledb, result.metaData)
    if (resultSet === undefined) return
    for (;;) {
      if (isAborted(signal)) throw abortError(signal!)
      const batch = await resultSet.getRows(200)
      for (const raw of batch) yield convertRow(columns, raw) as R
      if (batch.length < 200) return
    }
  } catch (error) {
    if (isAborted(signal)) throw abortError(signal!)
    throw queryError(context, error, bindings)
  } finally {
    await resultSet?.close().catch(() => undefined)
  }
}

// ── sessions and transactions ──────────────────────────────────────────────────

let savepointCounter = 0

function makeTransaction(context: Context, connection: OracleDb.Connection): DriverTransaction {
  const session: Session = { connection, inTransaction: true }
  // One call at a time on the connection; the queue also holds it while a stream is open.
  let queue: Promise<unknown> = Promise.resolve()
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work)
    queue = next.catch(() => undefined)
    return next
  }
  let closed = false
  const finish = async (statement: 'commit' | 'rollback'): Promise<void> => {
    await queue
    await session.pending
    if (closed) return
    closed = true
    try {
      if (statement === 'commit') await connection.commit()
      else await connection.rollback()
    } catch (error) {
      throw queryError(context, error, [])
    } finally {
      await connection.close().catch(() => undefined)
    }
  }
  const query = <R extends Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): Promise<QueryResult<R>> =>
    serial(async () => {
      await session.pending
      return run<R>(context, session, sql, bindings, options)
    })
  async function* streamRows<R extends Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): AsyncIterable<R> {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const turn = queue
    queue = turn.then(() => held)
    await turn
    try {
      yield* stream<R>(context, session, sql, bindings, options)
    } finally {
      release()
    }
  }
  const savepoint = async (): Promise<DriverTransaction> => {
    const name = `fct_sp_${++savepointCounter}`
    await query(`savepoint ${name}`)
    return {
      dialect: oracleDialect,
      query,
      stream: streamRows,
      // Oracle has no RELEASE SAVEPOINT; the work stays part of the outer transaction.
      commit: async () => undefined,
      rollback: async () => {
        await query(`rollback to savepoint ${name}`)
      },
      savepoint,
    }
  }
  return { dialect: oracleDialect, query, stream: streamRows, commit: () => finish('commit'), rollback: () => finish('rollback'), savepoint }
}

// ── driver ─────────────────────────────────────────────────────────────────────

async function loadOracle(): Promise<OracleModule> {
  try {
    const mod = (await import('oracledb')) as OracleModule & { default?: OracleModule }
    return typeof mod.createPool === 'function' ? mod : (mod.default as OracleModule)
  } catch (error) {
    throw new FactoriaError('FCT_E070', 'The "oracledb" package is required for the Oracle driver. Install it: pnpm add oracledb', { cause: error, meta: { driver: 'oracle' } })
  }
}

const SESSION_SETUP = [
  ...Object.entries(ORACLE_SESSION_FORMATS).map(([key, value]) => `alter session set ${key} = '${value}'`),
  "alter session set time_zone = '+00:00'",
]

export const oracleDriver: DatabaseDriver<OracleOptions> = {
  name: 'oracle',
  dialect: oracleDialect,
  async connect(options: OracleOptions): Promise<DriverConnection> {
    const oracledb = await loadOracle()
    installDatePartsHook()
    const port = options.port ?? 1521
    const context: Context = { oracledb, target: `${options.host}:${port}/${options.serviceName}`, secrets: [options.password] }
    let pool: OracleDb.Pool
    try {
      pool = await oracledb.createPool({
        user: options.user,
        password: options.password,
        connectString: `${options.host}:${port}/${options.serviceName}`,
        poolMin: 0,
        poolMax: options.pool?.max ?? 10,
        poolIncrement: 1,
        // Runs once per new session: ISO formats and UTC, so text conversions are exact.
        sessionCallback: (connection: OracleDb.Connection, _tag: string, done: (error?: Error) => void) => {
          const setup = async (): Promise<void> => {
            for (const statement of SESSION_SETUP) await connection.execute(statement)
          }
          setup().then(() => done(), (error: unknown) => done(error as Error))
        },
      })
    } catch (error) {
      throw connectionError(context, error)
    }
    const checkout = async (): Promise<OracleDb.Connection> => {
      try {
        return await pool.getConnection()
      } catch (error) {
        throw connectionError(context, error)
      }
    }
    // Fail fast with FCT_E070 instead of on the first query.
    try {
      await (await checkout()).close()
    } catch (error) {
      await pool.close(0).catch(() => undefined)
      throw error
    }

    return {
      dialect: oracleDialect,
      async query<R extends Row>(sql: string, bindings?: readonly DbValue[], queryOptions?: QueryOptions): Promise<QueryResult<R>> {
        if (isAborted(queryOptions?.signal)) throw abortError(queryOptions!.signal!)
        const session: Session = { connection: await checkout(), inTransaction: false }
        try {
          return await run<R>(context, session, sql, bindings, queryOptions)
        } finally {
          releaseWhenIdle(session)
        }
      },
      async *stream<R extends Row>(sql: string, bindings?: readonly DbValue[], queryOptions?: QueryOptions): AsyncIterable<R> {
        if (isAborted(queryOptions?.signal)) throw abortError(queryOptions!.signal!)
        const session: Session = { connection: await checkout(), inTransaction: false }
        try {
          yield* stream<R>(context, session, sql, bindings, queryOptions)
        } finally {
          await session.pending
          await session.connection.close().catch(() => undefined)
        }
      },
      async begin(): Promise<DriverTransaction> {
        // Oracle starts a transaction implicitly with the first statement; autoCommit is off on this connection.
        return makeTransaction(context, await checkout())
      },
      async close(closeOptions?: { readonly timeout?: number }): Promise<void> {
        await pool.close(Math.ceil((closeOptions?.timeout ?? 10_000) / 1000))
      },
    }
  },
}

/** An Oracle connection config: `oracle({ host: '127.0.0.1', serviceName: 'FREEPDB1', user: 'app', password })`. */
export function oracle(options: OracleOptions): ConnectionConfig<OracleOptions> {
  return { dialect: oracleDialect, driver: async () => oracleDriver, options, ...(options.pool === undefined ? {} : { pool: options.pool }) }
}
