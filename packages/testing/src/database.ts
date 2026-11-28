import { AsyncLocalStorage } from 'node:async_hooks'
import { tracingChannels } from '@factoria-js/core'
import type {
  ColumnDefinition,
  Database,
  DbValue,
  Dialect,
  QueryBuilder,
  QueryOptions,
  QueryResult,
  Row,
  SchemaBuilder,
  Transaction,
} from '@factoria-js/database'

/** One SQL query recorded by {@link fakeDatabase} or {@link spyDatabase}. */
export interface RecordedQuery {
  readonly sql: string
  readonly bindings: readonly DbValue[]
}

/** Stubs and configuration for {@link fakeDatabase}. */
export interface FakeDatabaseOptions {
  /** Connection name. Default `'fake'`. */
  readonly name?: string
  /** Dialect exposed on `db.dialect`. Defaults to a minimal SQLite-compatible dialect. */
  readonly dialect?: Dialect
  /** Stub implementation for `query()` and `rawQuery()`. */
  readonly query?: (sql: string, bindings: readonly DbValue[], options?: QueryOptions) => Promise<QueryResult<Row>> | QueryResult<Row>
  /** Stub implementation for `stream()`. */
  readonly stream?: (sql: string, bindings: readonly DbValue[], options?: QueryOptions) => AsyncIterable<Row>
  /** Stub implementation for `transaction()`. */
  readonly transaction?: Database['transaction']
}

/** A fake {@link Database} that records every `query`, `rawQuery`, and `stream` call and throws on unstubbed methods. */
export interface FakeDatabase extends Database {
  /** Every recorded `{ sql, bindings }` call in execution order. */
  readonly queries: readonly RecordedQuery[]
  /** Clears `queries`. */
  clear(): void
}

/** A {@link Database} wrapper that delegates every call to the underlying database while recording queries. */
export interface SpyDatabase extends Database {
  /** Every recorded `{ sql, bindings }` call in execution order. */
  readonly queries: readonly RecordedQuery[]
  /** Clears `queries`. */
  clear(): void
}

const defaultDialect: Dialect = Object.freeze({
  name: 'sqlite',
  quoteIdentifier: (name: string) => `"${name.replaceAll('"', '""')}"`,
  placeholder: () => '?',
  supportsReturning: true,
  transactionalDdl: true,
  columnType: (column: ColumnDefinition) => column.type,
  toDriver: (value: DbValue) => value,
  fromDriver: (value: unknown) => value as DbValue,
  migrationPreamble: () => undefined,
})

function unstubbedSchema(prefix: string): SchemaBuilder {
  return new Proxy(Object.create(null) as object, {
    get(_target, prop) {
      if (typeof prop !== 'string' || prop === 'then') return undefined
      return () => {
        throw new Error(`${prefix}: schema.${prop}() is not stubbed`)
      }
    },
  }) as SchemaBuilder
}

/**
 * Returns a typed `Database` test double whose unstubbed methods throw a clear error and that
 * records every `{ sql, bindings }` passed to `query`, `rawQuery`, and `stream`.
 */
export function fakeDatabase(options: FakeDatabaseOptions = {}): FakeDatabase {
  const queries: RecordedQuery[] = []
  const dialect = options.dialect ?? defaultDialect
  const name = options.name ?? 'fake'

  const query: Database['query'] = async <R extends Row = Row>(
    sql: string,
    bindings: readonly DbValue[] = [],
    queryOptions?: QueryOptions,
  ): Promise<QueryResult<R>> => {
    queries.push({ sql, bindings: [...bindings] })
    if (options.query === undefined) {
      throw new Error(`fakeDatabase: query() is not stubbed (sql: ${sql})`)
    }
    return (await options.query(sql, bindings, queryOptions)) as QueryResult<R>
  }

  const stream: Database['stream'] = <R extends Row = Row>(
    sql: string,
    bindings: readonly DbValue[] = [],
    queryOptions?: QueryOptions,
  ): AsyncIterable<R> => {
    queries.push({ sql, bindings: [...bindings] })
    if (options.stream === undefined) {
      throw new Error(`fakeDatabase: stream() is not stubbed (sql: ${sql})`)
    }
    return options.stream(sql, bindings, queryOptions) as AsyncIterable<R>
  }

  const transaction: Database['transaction'] = ((work?: (trx: Transaction) => Promise<unknown>) => {
    if (options.transaction === undefined) {
      return Promise.reject(new Error('fakeDatabase: transaction() is not stubbed'))
    }
    return work === undefined ? options.transaction() : options.transaction(work)
  }) as Database['transaction']

  return {
    name,
    dialect,
    queries,
    clear: () => {
      queries.length = 0
    },
    query,
    rawQuery: query,
    stream,
    transaction,
    from: (table: string) => {
      throw new Error(`fakeDatabase: from("${table}") is not stubbed`)
    },
    connection: (connectionName: string) => {
      throw new Error(`fakeDatabase: connection("${connectionName}") is not stubbed`)
    },
    schema: unstubbedSchema('fakeDatabase'),
  }
}

const activeSpy = new AsyncLocalStorage<RecordedQuery[]>()
let activeSubscribers = 0
const traceSubscriber = {
  start(message: unknown): void {
    const queries = activeSpy.getStore()
    if (queries === undefined) return
    const record = message as { readonly sql?: unknown; readonly bindings?: readonly DbValue[] }
    if (typeof record.sql === 'string') {
      queries.push({ sql: record.sql, bindings: [...(record.bindings ?? [])] })
    }
  },
}

async function withDbTrace<T>(queries: RecordedQuery[], fn: () => Promise<T>): Promise<T> {
  if (activeSubscribers++ === 0) tracingChannels.dbQuery.subscribe(traceSubscriber)
  try {
    return await activeSpy.run(queries, fn)
  } finally {
    if (--activeSubscribers === 0) tracingChannels.dbQuery.unsubscribe(traceSubscriber)
  }
}

function wrapAsyncIterable<R>(queries: RecordedQuery[], make: () => AsyncIterable<R>): AsyncIterable<R> {
  return {
    async *[Symbol.asyncIterator]() {
      const iterable = make()
      const iterator = iterable[Symbol.asyncIterator]()
      try {
        for (;;) {
          const step = await withDbTrace(queries, () => iterator.next())
          if (step.done) break
          yield step.value
        }
      } finally {
        await iterator.return?.()
      }
    },
  }
}

function isBuilderLike(value: unknown): value is QueryBuilder {
  return typeof value === 'object' && value !== null && typeof (value as { toSQL?: unknown }).toSQL === 'function'
}

function wrapQueryBuilder<R extends Row>(builder: QueryBuilder<R>, queries: RecordedQuery[]): QueryBuilder<R> {
  return new Proxy(builder, {
    get(target, prop, receiver) {
      const member = Reflect.get(target, prop, receiver)
      if (typeof member !== 'function') return member
      if (prop === 'toSQL') {
        return (...args: unknown[]) => Reflect.apply(member, target, args)
      }
      if (prop === 'stream') {
        return (...args: unknown[]) => {
          const compiled = target.toSQL()
          queries.push({ sql: compiled.sql, bindings: [...compiled.bindings] })
          return Reflect.apply(member, target, args)
        }
      }
      if (prop === 'chunkById') {
        return (...args: unknown[]) => wrapAsyncIterable(queries, () => Reflect.apply(member, target, args) as AsyncIterable<never>)
      }
      return (...args: unknown[]) => {
        if (activeSubscribers++ === 0) tracingChannels.dbQuery.subscribe(traceSubscriber)
        let decremented = false
        const release = (): void => {
          if (decremented) return
          decremented = true
          if (--activeSubscribers === 0) tracingChannels.dbQuery.unsubscribe(traceSubscriber)
        }
        try {
          const outcome = activeSpy.run(queries, () => Reflect.apply(member, target, args) as unknown)
          if (isBuilderLike(outcome)) {
            release()
            return wrapQueryBuilder(outcome, queries)
          }
          if (outcome instanceof Promise) {
            return outcome.finally(release)
          }
          release()
          return outcome
        } catch (error) {
          release()
          throw error
        }
      }
    },
  })
}

function wrapSchema(schema: SchemaBuilder, queries: RecordedQuery[]): SchemaBuilder {
  const proxy: SchemaBuilder = new Proxy(schema, {
    get(target, prop, receiver) {
      const member = Reflect.get(target, prop, receiver)
      if (typeof member !== 'function') return member
      return (...args: unknown[]) => {
        if (activeSubscribers++ === 0) tracingChannels.dbQuery.subscribe(traceSubscriber)
        let decremented = false
        const release = (): void => {
          if (decremented) return
          decremented = true
          if (--activeSubscribers === 0) tracingChannels.dbQuery.unsubscribe(traceSubscriber)
        }
        try {
          const outcome = activeSpy.run(queries, () => Reflect.apply(member, target, args) as unknown)
          if (outcome === target) {
            release()
            return proxy
          }
          if (outcome instanceof Promise) {
            return outcome.finally(release)
          }
          release()
          return outcome
        } catch (error) {
          release()
          throw error
        }
      }
    },
  })
  return proxy
}

function wrapTransaction(trx: Transaction, queries: RecordedQuery[]): Transaction {
  const query: Transaction['query'] = (sql, bindings = [], queryOptions) => {
    queries.push({ sql, bindings: [...bindings] })
    return trx.query(sql, bindings, queryOptions)
  }
  const rawQuery: Transaction['rawQuery'] = (sql, bindings = [], queryOptions) => {
    queries.push({ sql, bindings: [...bindings] })
    return trx.rawQuery(sql, bindings, queryOptions)
  }
  const stream: Transaction['stream'] = (sql, bindings = [], queryOptions) => {
    queries.push({ sql, bindings: [...bindings] })
    return trx.stream(sql, bindings, queryOptions)
  }
  const transaction: Transaction['transaction'] = ((work?: (inner: Transaction) => Promise<unknown>) => {
    if (work === undefined) return trx.transaction().then((inner) => wrapTransaction(inner, queries))
    return trx.transaction((inner) => work(wrapTransaction(inner, queries)))
  }) as Transaction['transaction']

  return {
    dialect: trx.dialect,
    get committed() {
      return trx.committed
    },
    query,
    rawQuery,
    stream,
    from: <R extends Row = Row>(table: string) => trx.from<R>(table),
    commit: () => trx.commit(),
    rollback: () => trx.rollback(),
    transaction,
    [Symbol.asyncDispose]: () => trx[Symbol.asyncDispose](),
  }
}

/**
 * Wraps a real `Database` so every query (`query`, `rawQuery`, `stream`, `from()`, `schema`,
 * and queries on `transaction()` / `connection()`) is recorded as `{ sql, bindings }` while
 * delegating to the underlying database.
 */
export function spyDatabase(db: Database): SpyDatabase {
  const queries: RecordedQuery[] = []

  const wrap = (target: Database): SpyDatabase => {
    const query: Database['query'] = (sql, bindings = [], queryOptions) => {
      queries.push({ sql, bindings: [...bindings] })
      return target.query(sql, bindings, queryOptions)
    }
    const rawQuery: Database['rawQuery'] = (sql, bindings = [], queryOptions) => {
      queries.push({ sql, bindings: [...bindings] })
      return target.rawQuery(sql, bindings, queryOptions)
    }
    const stream: Database['stream'] = (sql, bindings = [], queryOptions) => {
      queries.push({ sql, bindings: [...bindings] })
      return target.stream(sql, bindings, queryOptions)
    }
    const transaction: Database['transaction'] = ((work?: (trx: Transaction) => Promise<unknown>) => {
      if (work === undefined) return target.transaction().then((trx) => wrapTransaction(trx, queries))
      return target.transaction((trx) => work(wrapTransaction(trx, queries)))
    }) as Database['transaction']

    return {
      get name() {
        return target.name
      },
      get dialect() {
        return target.dialect
      },
      queries,
      clear: () => {
        queries.length = 0
      },
      query,
      rawQuery,
      stream,
      from: <R extends Row = Row>(table: string) => wrapQueryBuilder(target.from<R>(table), queries),
      transaction,
      connection: (connectionName: string) => wrap(target.connection(connectionName)),
      get schema() {
        return wrapSchema(target.schema, queries)
      },
    }
  }

  return wrap(db)
}
