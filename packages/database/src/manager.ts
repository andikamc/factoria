import { FactoriaError, TRACING_CHANNELS, currentContext, isFactoriaError, traceAsync, tracingChannels } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'
import type {
  ConnectionConfig,
  Database,
  DatabaseConfig,
  DatabaseManager,
  DbValue,
  Dialect,
  DriverConnection,
  DriverTransaction,
  QueryBuilder,
  QueryOptions,
  QueryResult,
  Queryable,
  Row,
  SchemaBuilder,
  Transaction,
} from './contracts.ts'
import { createQueryBuilder } from './query/builder.ts'
import type { Runner } from './query/builder.ts'
import { createSchemaBuilder } from './schema.ts'

/** Identity helper that types named connections. */
export function defineDatabaseConfig<const Connections extends Readonly<Record<string, ConnectionConfig>>>(config: {
  readonly default: keyof Connections & string
  readonly connections: Connections
}): DatabaseConfig<keyof Connections & string> {
  if (!(config.default in config.connections)) {
    throw new FactoriaError('FCT_E070', `The default database connection "${config.default}" is not in connections.`)
  }
  return config
}

/** Options for `createDatabaseManager()`. */
export interface DatabaseManagerOptions {
  readonly logger?: Logger
}

/** Configs of the managers this module created, for helpers that need a FRESH connection (the outage guard). */
const CONFIGS = new WeakMap<object, DatabaseConfig>()

/** The config of connection `name` (default: the manager's default) of a manager from `createDatabaseManager`. */
export function connectionConfigOf(manager: DatabaseManager, name?: string): { readonly name: string; readonly config: ConnectionConfig } | undefined {
  const config = CONFIGS.get(manager)
  if (config === undefined) return undefined
  const key = name ?? config.default
  const connection = (config.connections as Readonly<Record<string, ConnectionConfig | undefined>>)[key]
  return connection === undefined ? undefined : { name: key, config: connection }
}

function finished(): FactoriaError {
  return new FactoriaError('FCT_E076', 'This transaction is already committed or rolled back; start a new one.')
}

/** Runs `work` and, when it throws, rolls back and rethrows the ORIGINAL error (never a SuppressedError, #6). */
async function runInTransaction<T>(trx: Transaction, work: (trx: Transaction) => Promise<T>): Promise<T> {
  let result: T
  try {
    result = await work(trx)
  } catch (error) {
    if (!trx.committed && !isFinished(trx)) {
      try {
        await trx.rollback()
      } catch (rollbackError) {
        // The rollback error is attached, but the caller sees the error that caused it.
        if (error instanceof Error && error.cause === undefined) Object.defineProperty(error, 'cause', { value: rollbackError, configurable: true })
      }
    }
    throw error
  }
  if (!isFinished(trx)) await trx.commit()
  return result
}

const FINISHED = new WeakSet<Transaction>()
function isFinished(trx: Transaction): boolean {
  return FINISHED.has(trx)
}

/** Wraps a driver transaction (or savepoint) with the public `Transaction` API. */
function wrapTransaction(dialect: Dialect, driver: DriverTransaction): Transaction {
  let committed = false
  let done = false
  const guard = (): void => {
    if (done) throw finished()
  }
  const runner: Runner = {
    dialect,
    query: async (sql, bindings, options) => {
      guard()
      return driver.query(sql, bindings, options)
    },
    stream: (sql, bindings, options) => {
      guard()
      return driver.stream(sql, bindings, options)
    },
  }
  const trx: Transaction = {
    dialect,
    get committed() {
      return committed
    },
    query: runner.query,
    stream: runner.stream,
    from: <R extends Row = Row>(table: string): QueryBuilder<R> => {
      guard()
      return createQueryBuilder<R>(runner, table)
    },
    rawQuery: <R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], options?: QueryOptions) => runner.query<R>(sql, bindings, options),
    async commit() {
      guard()
      done = true
      FINISHED.add(trx)
      await driver.commit()
      committed = true
    },
    async rollback() {
      guard()
      done = true
      FINISHED.add(trx)
      await driver.rollback()
    },
    transaction: (async <T>(work?: (inner: Transaction) => Promise<T>) => {
      guard()
      const inner = wrapTransaction(dialect, await driver.savepoint())
      return work === undefined ? inner : runInTransaction(inner, work)
    }) as Transaction['transaction'],
    async [Symbol.asyncDispose]() {
      // `await using trx = await db.transaction()` without commit() rolls back.
      if (!done) await trx.rollback()
    },
  }
  return trx
}

interface Slot {
  readonly config: ConnectionConfig
  connection: Promise<DriverConnection> | undefined
  /** Read replicas of this connection, opened lazily like the primary. */
  readonly replicas: { readonly config: ConnectionConfig; connection: Promise<DriverConnection> | undefined }[]
  next: number
}

const BLOCK_COMMENT_END = String.fromCharCode(42, 47)

// The statement without leading whitespace and without leading line or block comments.
function stripLeadingComments(sql: string): string {
  let rest = sql
  for (;;) {
    rest = rest.trimStart()
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n')
      rest = end === -1 ? '' : rest.slice(end + 1)
    } else if (rest.startsWith('/*')) {
      const end = rest.indexOf(BLOCK_COMMENT_END, 2)
      // An unterminated comment leaves nothing to read, so the statement goes to the primary.
      rest = end === -1 ? '' : rest.slice(end + 2)
    } else {
      return rest
    }
  }
}

/**
 * Statements that only read. Anything else (writes, DDL, SET, CALL, locking reads, SELECT … INTO) goes to the
 * primary. A false positive only costs a primary read, so the checks err toward the primary.
 */
function isPlainRead(sql: string): boolean {
  const head = stripLeadingComments(sql).slice(0, 17).toLowerCase()
  if (!(head.startsWith('select') || head.startsWith('with') || head.startsWith('pragma table_info'))) return false
  const lower = sql.toLowerCase()
  // A CTE can write (WITH … INSERT), and locking reads must see the primary.
  return !/\b(insert|update|delete|merge)\b/.test(lower) && !/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/.test(lower) && !lower.includes('lock in share mode') && !/\bselect\b[^;]*?\binto\b/.test(lower)
}

const STICKY = Symbol.for('factoria.database.wrote')

/** True when the current request already wrote to `connection`: its reads stay on the primary. */
function stickyToPrimary(connection: string): boolean {
  const written = currentContext()?.locals.get(STICKY) as Set<string> | undefined
  return written?.has(connection) === true
}

function markWritten(connection: string): void {
  const locals = currentContext()?.locals
  if (locals === undefined) return
  let written = locals.get(STICKY) as Set<string> | undefined
  if (written === undefined) {
    written = new Set()
    locals.set(STICKY, written)
  }
  written.add(connection)
}

function connectionError(name: string, cause: unknown): FactoriaError {
  // FCT_E075 (invalid session/driver option), FCT_E122 (connect retries exhausted) and FCT_E123 (connection registry) keep their own code and status.
  if (isFactoriaError(cause) && (cause.code === 'FCT_E070' || cause.code === 'FCT_E075' || cause.code === 'FCT_E122' || cause.code === 'FCT_E123')) return cause
  const reason = cause instanceof Error ? cause.message : String(cause)
  return new FactoriaError('FCT_E070', `The "${name}" database connection could not be opened: ${reason}`, { cause, meta: { connection: name } })
}

/** Opens `target` once (a primary or a replica) and caches the pending connection. */
function connect(name: string, target: { readonly config: ConnectionConfig; connection: Promise<DriverConnection> | undefined }): Promise<DriverConnection> {
  target.connection ??= (async () => {
    try {
      const driver = await target.config.driver()
      return await driver.connect(target.config.options)
    } catch (error) {
      target.connection = undefined
      throw connectionError(name, error)
    }
  })()
  return target.connection
}
/**
 * Holds every named connection. A connection, and its client library, is loaded on the
 * first query, then reused. `close()` closes the opened ones.
 */
export function createDatabaseManager(config: DatabaseConfig, options: DatabaseManagerOptions = {}): DatabaseManager {
  const slots = new Map<string, Slot>()
  for (const [name, connection] of Object.entries(config.connections)) {
    const primary = connection as ConnectionConfig
    for (const replica of primary.replicas ?? []) {
      if (replica.dialect.name !== primary.dialect.name) throw new FactoriaError('FCT_E070', `Connection "${name}": a read replica uses ${replica.dialect.name} but the primary uses ${primary.dialect.name}.`)
    }
    slots.set(name, { config: primary, connection: undefined, replicas: (primary.replicas ?? []).map((replica) => ({ config: replica, connection: undefined })), next: 0 })
  }
  const views = new Map<string, Database>()

  const open = (name: string): Promise<DriverConnection> => {
    const slot = slots.get(name)
    if (slot === undefined) return Promise.reject(new FactoriaError('FCT_E070', `There is no database connection named "${name}". Configured: ${[...slots.keys()].join(', ')}.`))
    slot.connection ??= (async () => {
      try {
        const driver = await slot.config.driver()
        return await driver.connect(slot.config.options)
      } catch (error) {
        slot.connection = undefined
        throw connectionError(name, error)
      }
    })()
    return slot.connection
  }



  /**
   * A replica for a plain read outside a write-sticky request, else the primary. A replica that cannot
   * connect is skipped with a warning; only connection failures move on, never a query error.
   */
  const openFor = async (name: string, sql: string): Promise<DriverConnection> => {
    const slot = slots.get(name)
    if (slot === undefined || slot.replicas.length === 0) return open(name)
    if (!isPlainRead(sql)) {
      markWritten(name)
      return open(name)
    }
    if (stickyToPrimary(name)) return open(name)
    const start = slot.next++
    for (let attempt = 0; attempt < slot.replicas.length; attempt++) {
      const replica = slot.replicas[(start + attempt) % slot.replicas.length]!
      try {
        return await connect(name, replica)
      } catch (error) {
        options.logger?.warn({ connection: name, err: error instanceof Error ? error.message : String(error) }, 'Database read replica failed to connect; trying next replica or primary')
      }
    }
    return open(name)
  }

  const view = (name: string): Database => {
    const existing = views.get(name)
    if (existing !== undefined) return existing
    const slot = slots.get(name)
    // An unknown name still returns a view; its first query fails with FCT_E070, like a lazy connection.
    const dialect = slot?.config.dialect
    const runner: Runner & Queryable = {
      get dialect(): Dialect {
        if (dialect === undefined) throw new FactoriaError('FCT_E070', `There is no database connection named "${name}".`)
        return dialect
      },
      query: async (sql, bindings = [], queryOptions) => {
        queryOptions?.signal?.throwIfAborted()
        // Published on factoria:db.query for OpenTelemetry and the inspector; free without subscribers.
        if (!tracingChannels.dbQuery.hasSubscribers) return (await openFor(name, sql)).query(sql, bindings, queryOptions)
        const context = { connection: name, sql, bindings, dialect: dialect?.name }
        return traceAsync(TRACING_CHANNELS.dbQuery, context, async () => (await openFor(name, sql)).query(sql, bindings, queryOptions))
      },
      stream: (sql, bindings = [], queryOptions) => ({
        async *[Symbol.asyncIterator]() {
          queryOptions?.signal?.throwIfAborted()
          yield* (await open(name)).stream(sql, bindings, queryOptions)
        },
      }) as AsyncIterable<never>,
    }
    let schema: SchemaBuilder | undefined
    const database: Database = {
      name,
      get dialect() {
        return runner.dialect
      },
      query: runner.query,
      stream: runner.stream,
      from: <R extends Row = Row>(table: string) => createQueryBuilder<R>(runner, table),
      rawQuery: <R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], queryOptions?: QueryOptions): Promise<QueryResult<R>> => runner.query<R>(sql, bindings, queryOptions),
      transaction: (async <T>(work?: (trx: Transaction) => Promise<T>) => {
        // Transactions always run on the primary, and make the rest of the request sticky to it.
        markWritten(name)
        const trx = wrapTransaction(runner.dialect, await (await open(name)).begin())
        return work === undefined ? trx : runInTransaction(trx, work)
      }) as Database['transaction'],
      connection: (other: string) => view(other),
      get schema() {
        schema ??= createSchemaBuilder(runner.dialect, runner)
        return schema
      },
    }
    if (slot !== undefined) views.set(name, database)
    return database
  }

  const main = view(config.default)
  const manager: DatabaseManager = {
    get name() {
      return main.name
    },
    get dialect() {
      return main.dialect
    },
    query: (sql, bindings, queryOptions) => main.query(sql, bindings, queryOptions),
    stream: (sql, bindings, queryOptions) => main.stream(sql, bindings, queryOptions),
    from: (table) => main.from(table),
    rawQuery: (sql, bindings, queryOptions) => main.rawQuery(sql, bindings, queryOptions),
    transaction: ((work?: (trx: Transaction) => Promise<unknown>) => (work === undefined ? main.transaction() : main.transaction(work))) as Database['transaction'],
    connection: (name) => view(name),
    get schema() {
      return main.schema
    },
    names: [...slots.keys()],
    async close() {
      for (const [name, slot] of slots) {
        for (const replica of slot.replicas) {
          if (replica.connection === undefined) continue
          try {
            await (await replica.connection).close({ timeout: 10_000 })
          } catch (error) {
            options.logger?.warn({ connection: name, err: error instanceof Error ? error.message : String(error) }, 'Closing a database replica failed')
          } finally {
            replica.connection = undefined
          }
        }
      }
      const opened = [...slots.entries()].filter(([, slot]) => slot.connection !== undefined)
      const errors: unknown[] = []
      for (const [name, slot] of opened) {
        try {
          const connection = await slot.connection
          await connection?.close({ timeout: 10_000 })
        } catch (error) {
          options.logger?.warn({ connection: name, err: error instanceof Error ? error.message : String(error) }, 'Closing a database connection failed')
          errors.push(error)
        } finally {
          slot.connection = undefined
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, `Failed to close ${errors.length} database connection(s)`)
    },
  }
  CONFIGS.set(manager, config)
  return manager
}
