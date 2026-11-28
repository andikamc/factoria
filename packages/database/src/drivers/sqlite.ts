/**
 * SQLite driver on the built-in `node:sqlite`: no client library to install.
 *
 * `DatabaseSync` is synchronous, so every statement is serialized through a promise queue: a
 * transaction holds the queue until it finishes, and pool-level queries wait for it. Integers are
 * read as bigint and narrowed to number when safe, because values above 2^53 otherwise throw.
 *
 * Streams never hold the queue while the consumer is away: on a file database each stream reads through its
 * own read-only connection (a WAL reader); on `:memory:` and inside a transaction it reads bounded batches and
 * gives the queue back between them. A stream not pulled for `streamIdleMs` is closed.
 */
import { FactoriaError } from '@factoria-js/core'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { DatabaseDriver, DbValue, DriverConnection, DriverTransaction, QueryOptions, QueryResult, Row } from '../contracts.ts'
import { parseJsonColumn, toInteger } from '../dialects/base.ts'
import { sqliteColumnType, sqliteDialect } from '../dialects/sqlite.ts'

export interface SqliteOptions {
  /** A file path, or `:memory:`. */
  readonly file: string
  /** Open read-only. */
  readonly readOnly?: boolean
  /** Milliseconds to wait for a lock held by another process. Default 5 000. */
  readonly busyTimeout?: number
  /**
   * How `json` columns come back. Default `'text'`, the JSON text as stored. `'object'` returns the parsed value; text that is
   * not valid JSON stays text. A JSON column's value is then a `JsonValue`, not a `DbValue`: read it with `rowOf(row).json()`.
   */
  readonly json?: 'text' | 'object'
  /**
   * A stream not pulled for this long is closed and releases its read connection or cursor; its next pull fails
   * with FCT_E071. Protects against iterators that are dropped without `return()`. Default 30 000.
   */
  readonly streamIdleMs?: number
}

const dialect = sqliteDialect
/** Rows read per turn of the connection queue by a stream that shares the connection (`:memory:`, transactions). */
const STREAM_BATCH = 256
const DEFAULT_STREAM_IDLE_MS = 30_000

/** True for databases a second connection cannot open: `:memory:` and the anonymous temporary database. */
function isPrivateDatabase(file: string): boolean {
  return file === ':memory:' || file === '' || file.includes('mode=memory')
}

function queryError(error: unknown): FactoriaError {
  if (error instanceof FactoriaError) return error
  const raw = error as { errcode?: unknown; errstr?: unknown; code?: unknown; message?: unknown }
  const meta: Record<string, unknown> = { driver: 'sqlite' }
  if (typeof raw?.errcode === 'number') meta.engineCode = raw.errcode
  if (typeof raw?.errstr === 'string') meta.engineMessage = raw.errstr
  return new FactoriaError('FCT_E071', typeof raw?.message === 'string' ? raw.message : String(error), { cause: error, meta })
}

function bind(bindings: readonly DbValue[]): unknown[] {
  return bindings.map((value) => dialect.toDriver(value))
}

type Columns = ReturnType<StatementSync['columns']>

function convert(columns: Columns, raw: Record<string, unknown>, json: 'text' | 'object'): Row {
  const out: Record<string, DbValue> = Object.create(null)
  for (const column of columns) {
    const value = raw[column.name]
    const type = sqliteColumnType(column.type)
    // Integers arrive as bigint (setReadBigInts); narrow them first, then let the declared type map them (boolean).
    out[column.name] =
      json === 'object' && type === 'json' && value !== null && value !== undefined
        ? (parseJsonColumn(value) as DbValue)
        : dialect.fromDriver(typeof value === 'bigint' ? toInteger(value) : value, type)
  }
  return out
}

/** True for statements that return rows (SELECT, PRAGMA, RETURNING …). */
function returnsRows(statement: StatementSync): boolean {
  return statement.columns().length > 0
}

function finishedError(): FactoriaError {
  return new FactoriaError('FCT_E076', 'This transaction is already committed or rolled back.')
}

class Queue {
  #tail: Promise<unknown> = Promise.resolve()
  /** Runs `work` after everything queued before it. */
  run<T>(work: () => Promise<T> | T): Promise<T> {
    const next = this.#tail.then(work, work)
    this.#tail = next.catch(() => undefined)
    return next
  }
}

function connect(options: SqliteOptions, DatabaseSyncClass: typeof DatabaseSync): DriverConnection {
  let db: DatabaseSync
  try {
    db = new DatabaseSyncClass(options.file, { readOnly: options.readOnly ?? false, enableForeignKeyConstraints: true, timeout: options.busyTimeout ?? 5000 })
    if (options.file !== ':memory:' && options.readOnly !== true) db.exec('PRAGMA journal_mode = WAL')
  } catch (error) {
    throw new FactoriaError('FCT_E070', `Could not open SQLite database "${options.file}": ${error instanceof Error ? error.message : String(error)}`, { cause: error, meta: { driver: 'sqlite' } })
  }
  const queue = new Queue()
  const jsonMode = options.json ?? 'text'
  let savepoints = 0
  let closed = false

  const execute = (sql: string, bindings: readonly DbValue[], queryOptions?: QueryOptions): QueryResult<Row> => {
    queryOptions?.signal?.throwIfAborted()
    if (closed) throw new FactoriaError('FCT_E070', 'The SQLite connection is closed.')
    try {
      const statement = db.prepare(sql)
      statement.setReadBigInts(true)
      if (returnsRows(statement)) {
        const columns = statement.columns()
        const rows = (statement.all(...(bind(bindings) as never[])) as Record<string, unknown>[]).map((row) => convert(columns, row, jsonMode))
        const write = /^\s*(insert|update|delete|replace)\b/i.test(sql)
        return { rows, rowCount: write ? rows.length : 0, insertId: undefined }
      }
      const result = statement.run(...(bind(bindings) as never[]))
      const insertId = /^\s*insert\b/i.test(sql) ? toInteger(result.lastInsertRowid) : undefined
      return { rows: [], rowCount: Number(result.changes), insertId }
    } catch (error) {
      throw queryError(error)
    }
  }

  const streamIdleMs = options.streamIdleMs ?? DEFAULT_STREAM_IDLE_MS
  if (!Number.isInteger(streamIdleMs) || streamIdleMs < 1) throw new FactoriaError('FCT_E070', 'sqlite() streamIdleMs must be a positive whole number of milliseconds.', { meta: { driver: 'sqlite' } })
  /** Releases of the streams still open, so `close()` never waits for an abandoned one. */
  const openStreams = new Set<() => void>()

  /**
   * Calls `expire` once the stream has not been pulled for `streamIdleMs`. `touch()` restarts the clock;
   * the timer is unref'd, so an abandoned stream never keeps the process alive.
   */
  const idleWatch = (expire: () => void): { touch(): void; stop(): void } => {
    let timer: NodeJS.Timeout | undefined
    const touch = (): void => {
      clearTimeout(timer)
      timer = setTimeout(expire, streamIdleMs)
      timer.unref()
    }
    touch()
    return { touch, stop: () => clearTimeout(timer) }
  }

  const idleError = (): FactoriaError =>
    new FactoriaError('FCT_E071', `The SQLite stream was closed while idle: it was not read for ${streamIdleMs} ms (streamIdleMs).`, { meta: { driver: 'sqlite', reason: 'idle' } })

  /**
   * A file database: the stream reads through its own read-only connection (a WAL reader), so it holds no lock
   * on the main connection. Queries and writes run while it is open; the stream keeps the snapshot it started
   * with. Only the current row is in memory.
   */
  async function* iterateOwnConnection(sql: string, bindings: readonly DbValue[], queryOptions?: QueryOptions): AsyncGenerator<Row> {
    const signal = queryOptions?.signal
    signal?.throwIfAborted()
    if (closed) throw new FactoriaError('FCT_E070', 'The SQLite connection is closed.')
    let reader: DatabaseSync | undefined
    let cursor: Iterator<Record<string, unknown>> | undefined
    let expired = false
    const release = (): void => {
      watch.stop()
      openStreams.delete(release)
      try {
        cursor?.return?.()
      } catch {
        // The statement is already finished.
      }
      cursor = undefined
      try {
        reader?.close()
      } catch {
        // Already closed.
      }
      reader = undefined
    }
    const watch = idleWatch(() => {
      expired = true
      release()
    })
    openStreams.add(release)
    try {
      let columns: Columns
      try {
        reader = new DatabaseSyncClass(options.file, { readOnly: true, enableForeignKeyConstraints: true, timeout: options.busyTimeout ?? 5000 })
        const statement = reader.prepare(sql)
        statement.setReadBigInts(true)
        columns = statement.columns()
        cursor = statement.iterate(...(bind(bindings) as never[])) as Iterator<Record<string, unknown>>
      } catch (error) {
        throw queryError(error)
      }
      for (;;) {
        signal?.throwIfAborted()
        if (expired || cursor === undefined) throw idleError()
        let step: IteratorResult<Record<string, unknown>>
        try {
          step = cursor.next()
        } catch (error) {
          throw queryError(error)
        }
        if (step.done === true) break
        yield convert(columns, step.value, jsonMode)
        // Pulled again: the consumer is alive.
        watch.touch()
      }
    } finally {
      release()
    }
  }

  /**
   * `:memory:` and transactions share one connection, so the stream reads `STREAM_BATCH` rows per turn of `run`
   * and gives the queue back between batches: other queries interleave, and a write that lands between two
   * batches may be seen by the rest of the stream. Only one batch is in memory.
   */
  async function* iterateBatches(run: <T>(work: () => Promise<T> | T) => Promise<T>, sql: string, bindings: readonly DbValue[], queryOptions?: QueryOptions): AsyncGenerator<Row> {
    const signal = queryOptions?.signal
    signal?.throwIfAborted()
    let cursor: Iterator<Record<string, unknown>> | undefined
    let columns: Columns = []
    let expired = false
    let finished = false
    const release = (): void => {
      watch.stop()
      openStreams.delete(release)
      // Resetting the statement runs on the queue, like every other use of the shared connection.
      const open = cursor
      cursor = undefined
      if (open !== undefined) void run(() => void open.return?.()).catch(() => undefined)
    }
    const watch = idleWatch(() => {
      expired = true
      release()
    })
    openStreams.add(release)
    try {
      // `finished` is set inside the batch callback when the cursor is exhausted; the loop ends after that batch.
      for (;;) {
        if (finished) break
        signal?.throwIfAborted()
        if (expired) throw idleError()
        const batch = await run(() => {
          if (closed) throw new FactoriaError('FCT_E070', 'The SQLite connection is closed.')
          if (expired) throw idleError()
          try {
            if (cursor === undefined) {
              const statement = db.prepare(sql)
              statement.setReadBigInts(true)
              columns = statement.columns()
              cursor = statement.iterate(...(bind(bindings) as never[])) as Iterator<Record<string, unknown>>
            }
            const rows: Row[] = []
            while (rows.length < STREAM_BATCH) {
              const step = cursor.next()
              if (step.done === true) {
                finished = true
                cursor = undefined
                break
              }
              rows.push(convert(columns, step.value, jsonMode))
            }
            return rows
          } catch (error) {
            throw queryError(error)
          }
        })
        for (const row of batch) {
          signal?.throwIfAborted()
          if (expired) throw idleError()
          yield row
          watch.touch()
        }
      }
    } finally {
      release()
    }
  }

  /** The stream for this connection: its own reader for a file database, shared batches otherwise. */
  const iterate = (run: <T>(work: () => Promise<T> | T) => Promise<T>, sql: string, bindings: readonly DbValue[], queryOptions: QueryOptions | undefined, shared: boolean): AsyncGenerator<Row> =>
    shared || isPrivateDatabase(options.file) ? iterateBatches(run, sql, bindings, queryOptions) : iterateOwnConnection(sql, bindings, queryOptions)

  /**
   * One transaction level. Level 0 is BEGIN/COMMIT/ROLLBACK; deeper levels are savepoints. `run`
   * is the transaction's own queue: the connection queue stays held until level 0 ends.
   */
  const level = (run: <T>(work: () => Promise<T> | T) => Promise<T>, savepoint: string | undefined, onEnd: () => void): DriverTransaction => {
    let done = false
    const end = async (statements: readonly string[]): Promise<void> => {
      if (done) throw finishedError()
      done = true
      try {
        await run(() => {
          for (const statement of statements) execute(statement, [])
        })
      } finally {
        onEnd()
      }
    }
    return {
      dialect,
      query: <R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], queryOptions?: QueryOptions) =>
        done ? Promise.reject(finishedError()) : run(() => execute(sql, bindings, queryOptions) as QueryResult<R>),
      stream: <R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], queryOptions?: QueryOptions) =>
        ({
          async *[Symbol.asyncIterator]() {
            if (done) throw finishedError()
            // Inside a transaction the stream must see the transaction's own writes: same connection, in batches.
            yield* iterate(run, sql, bindings, queryOptions, true) as AsyncGenerator<R>
          },
        }) as AsyncIterable<R>,
      commit: () => end([savepoint === undefined ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`]),
      rollback: () => end(savepoint === undefined ? ['ROLLBACK'] : [`ROLLBACK TO SAVEPOINT ${savepoint}`, `RELEASE SAVEPOINT ${savepoint}`]),
      savepoint: async () => {
        if (done) throw finishedError()
        const name = `fct_sp_${++savepoints}`
        await run(() => execute(`SAVEPOINT ${name}`, []))
        return level(run, name, () => undefined)
      },
    }
  }

  return {
    dialect,
    query: <R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], queryOptions?: QueryOptions) => queue.run(() => execute(sql, bindings, queryOptions) as QueryResult<R>),
    stream: <R extends Row = Row>(sql: string, bindings: readonly DbValue[] = [], queryOptions?: QueryOptions) =>
      iterate((work) => queue.run(work), sql, bindings, queryOptions, false) as AsyncIterable<R>,
    async begin(): Promise<DriverTransaction> {
      // Hold the connection queue for the whole transaction: other queries wait instead of joining it.
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let entered!: () => void
      const ready = new Promise<void>((resolve) => {
        entered = resolve
      })
      void queue.run(async () => {
        entered()
        await held
      })
      await ready
      try {
        execute('BEGIN', [])
      } catch (error) {
        release()
        throw error
      }
      const inner = new Queue()
      return level((work) => inner.run(work), undefined, release)
    },
    async close(): Promise<void> {
      // Streams still open (or abandoned) are released first: their readers close and nothing waits on them.
      // A copy, because each release removes itself from the set.
      for (const release of Array.from(openStreams)) release()
      await queue.run(() => {
        if (!closed) {
          closed = true
          db.close()
        }
      })
    },
  }
}

export const sqliteDriver: DatabaseDriver<SqliteOptions> = {
  name: 'sqlite',
  dialect,
  async connect(options: SqliteOptions): Promise<DriverConnection> {
    const { DatabaseSync: DatabaseSyncClass } = await import('node:sqlite')
    return connect(options, DatabaseSyncClass)
  },
}
