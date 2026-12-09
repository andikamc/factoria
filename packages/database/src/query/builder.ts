import { FactoriaError } from '@factoria-js/core'
import { notSupported } from '../dialects/base.ts'
import { assertUpsertDialect, compileInsertOrIgnore, compileUpsert } from './upsert.ts'
import type {
  CompiledQuery,
  CursorPage,
  DbValue,
  Dialect,
  Direction,
  Operator,
  Page,
  QueryBuilder,
  QueryOptions,
  QueryResult,
  Queryable,
  RowLockMode,
  RowLockOptions,
  Row,
  VectorMetric,
} from '../contracts.ts'

const OPERATORS: ReadonlySet<string> = new Set(['=', '!=', '<>', '<', '<=', '>', '>=', 'like', 'not like', 'ilike'])
const JOIN_OPERATORS: ReadonlySet<string> = new Set(['=', '!=', '<', '>', '<=', '>='])

type Where =
  | { readonly kind: 'compare'; readonly bool: 'and' | 'or'; readonly column: string; readonly operator: Operator; readonly value: DbValue }
  | { readonly kind: 'in'; readonly bool: 'and' | 'or'; readonly column: string; readonly values: readonly DbValue[]; readonly not: boolean }
  | { readonly kind: 'null'; readonly bool: 'and' | 'or'; readonly column: string; readonly not: boolean }
  | { readonly kind: 'between'; readonly bool: 'and' | 'or'; readonly column: string; readonly range: readonly [DbValue, DbValue] }
  | { readonly kind: 'group'; readonly bool: 'and' | 'or'; readonly wheres: readonly Where[] }
  | { readonly kind: 'raw'; readonly bool: 'and' | 'or'; readonly sql: string; readonly bindings: readonly DbValue[] }
  | { readonly kind: 'vectorDistance'; readonly bool: 'and' | 'or'; readonly column: string; readonly vector: readonly number[]; readonly metric: VectorMetric; readonly operator: VectorComparison; readonly max: number }

type VectorComparison = '<' | '<=' | '>' | '>='
type VectorOrder = { readonly column: string; readonly vector: readonly number[]; readonly metric: VectorMetric; readonly direction: Direction }

type JoinOperator = '=' | '!=' | '<' | '>' | '<=' | '>='
type JoinCondition = readonly [left: string, operator: JoinOperator, right: string]

interface Join {
  readonly type: 'inner' | 'left'
  readonly table: string
  readonly on: readonly { readonly left: string; readonly operator: string; readonly right: string }[]
}

interface State {
  readonly table: string
  readonly columns: readonly string[]
  readonly wheres: readonly Where[]
  readonly joins: readonly Join[]
  readonly orders: readonly { readonly column: string; readonly direction: Direction }[]
  readonly groups: readonly string[]
  readonly limit: number | undefined
  readonly offset: number | undefined
  readonly lock: { readonly mode: RowLockMode; readonly options: RowLockOptions } | undefined
  readonly vectorOrders: readonly VectorOrder[]
}

const VECTOR_OPERATORS: Readonly<Record<VectorMetric, string>> = { cosine: '<=>', l2: '<->', inner: '<#>' }
const VECTOR_COMPARISONS: ReadonlySet<string> = new Set(['<', '<=', '>', '>='])

/** pgvector distance measure; `l2` is the default, as in pgvector's own `<->`. Only PostgreSQL has pgvector. */
function vectorMetric(dialect: Dialect, metric: VectorMetric | undefined): VectorMetric {
  if (dialect.name !== 'postgres') throw notSupported(dialect.name, 'vector distance queries (pgvector)')
  if (metric !== undefined && !(metric in VECTOR_OPERATORS)) throw invalid(`"${String(metric)}" is not a vector metric (cosine, l2 or inner).`)
  return metric ?? 'l2'
}

/** The vector in pgvector's text form, bound as one parameter and cast in SQL (never spliced in). */
function vectorParameter(bindings: Bindings, vector: readonly number[]): string {
  if (vector.length === 0 || !vector.every((value) => Number.isFinite(value))) throw invalid('A vector needs at least one finite number.')
  return `${bindings.add(`[${vector.join(',')}]`)}::vector`
}

/** Runs SQL for a builder; transactions pass their own (finished-transaction checks live there). */
export interface Runner {
  readonly dialect: Dialect
  query: Queryable['query']
  stream: Queryable['stream']
}

function invalid(message: string): FactoriaError {
  return new FactoriaError('FCT_E075', message)
}

function assertCount(name: string, value: number, min = 0): number {
  if (!Number.isSafeInteger(value) || value < min) throw invalid(`${name} must be an integer ≥ ${min}, got ${String(value)}.`)
  return value
}

/** Accumulates bindings and hands out placeholders in order (`$1, $2…` or `?`). */
class Bindings {
  readonly values: DbValue[] = []
  readonly #dialect: Dialect
  constructor(dialect: Dialect) {
    this.#dialect = dialect
  }
  add(value: DbValue): string {
    this.values.push(value)
    return this.#dialect.placeholder(this.values.length - 1)
  }
}

function compileWheres(wheres: readonly Where[], dialect: Dialect, bindings: Bindings): string {
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const parts: string[] = []
  for (const [index, where] of wheres.entries()) {
    let sql: string
    switch (where.kind) {
      case 'compare': {
        const operator = where.operator === 'ilike' && dialect.name !== 'postgres' ? 'like' : where.operator
        sql = where.value === null && (operator === '=' || operator === '!=' || operator === '<>') ? `${q(where.column)} is ${operator === '=' ? '' : 'not '}null` : `${q(where.column)} ${operator} ${bindings.add(where.value)}`
        break
      }
      case 'in':
        // An empty IN list matches nothing (and NOT IN matches everything) instead of being a syntax error.
        sql = where.values.length === 0 ? (where.not ? '1 = 1' : '1 = 0') : `${q(where.column)} ${where.not ? 'not in' : 'in'} (${where.values.map((value) => bindings.add(value)).join(', ')})`
        break
      case 'null':
        sql = `${q(where.column)} is ${where.not ? 'not ' : ''}null`
        break
      case 'between':
        sql = `${q(where.column)} between ${bindings.add(where.range[0])} and ${bindings.add(where.range[1])}`
        break
      case 'group':
        if (where.wheres.length === 0) continue
        sql = `(${compileWheres(where.wheres, dialect, bindings)})`
        break
      case 'vectorDistance':
        sql = `(${q(where.column)} ${VECTOR_OPERATORS[where.metric]} ${vectorParameter(bindings, where.vector)}) ${where.operator} ${bindings.add(where.max)}`
        break
      case 'raw': {
        // `?` placeholders in raw SQL are renumbered for the dialect, in order.
        let cursor = 0
        sql = `(${where.sql.replaceAll('?', () => {
          const value = where.bindings[cursor++]
          if (value === undefined) throw invalid('whereRaw has more ? placeholders than bindings.')
          return bindings.add(value)
        })})`
        if (cursor !== where.bindings.length) throw invalid('whereRaw has more bindings than ? placeholders.')
        break
      }
    }
    parts.push(index === 0 || parts.length === 0 ? sql : `${where.bool} ${sql}`)
  }
  return parts.join(' ')
}

/** Encodes cursor values so bigint and Temporal survive the round trip. */
function encodeCursor(values: readonly DbValue[]): string {
  const tagged = values.map((value) => {
    if (typeof value === 'bigint') return { t: 'n', v: value.toString() }
    if (value instanceof Temporal.Instant) return { t: 'i', v: value.toString() }
    if (value instanceof Temporal.PlainDateTime) return { t: 'dt', v: value.toString() }
    if (value instanceof Temporal.PlainDate) return { t: 'd', v: value.toString() }
    if (value instanceof Uint8Array) return { t: 'b', v: Buffer.from(value).toString('base64') }
    return { t: 'j', v: value }
  })
  return Buffer.from(JSON.stringify(tagged)).toString('base64url')
}

function badCursor(): FactoriaError {
  return new FactoriaError('FCT_E142', 'The pagination cursor is not valid for this query.', { expose: true })
}

function decodeCursor(cursor: string, expected: number): DbValue[] {
  const bad = badCursor
  let parsed: unknown
  try {
    for (const char of cursor) {
      const code = char.charCodeAt(0)
      const ok = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || char === '-' || char === '_'
      if (!ok) throw bad()
    }
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw bad()
  }
  if (!Array.isArray(parsed) || parsed.length !== expected) throw bad()
  return parsed.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) throw bad()
    const { t, v } = entry as { t?: unknown; v?: unknown }
    try {
      if (t === 'n' && typeof v === 'string') return BigInt(v)
      if (t === 'i' && typeof v === 'string') return Temporal.Instant.from(v)
      if (t === 'dt' && typeof v === 'string') return Temporal.PlainDateTime.from(v)
      if (t === 'd' && typeof v === 'string') return Temporal.PlainDate.from(v)
      if (t === 'b' && typeof v === 'string') return new Uint8Array(Buffer.from(v, 'base64'))
      if (t === 'j' && (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) return v
    } catch {
      throw bad()
    }
    throw bad()
  })
}

/** The column name a row exposes for an ordering column (`posts.id` → `id`). */
function rowKey(column: string): string {
  const dot = column.lastIndexOf('.')
  return dot === -1 ? column : column.slice(dot + 1)
}

class Builder<R extends Row> implements QueryBuilder<R> {
  readonly #runner: Runner
  readonly #state: State

  constructor(runner: Runner, state: State) {
    this.#runner = runner
    this.#state = state
  }

  #with(patch: Partial<State>): Builder<R> {
    return new Builder<R>(this.#runner, { ...this.#state, ...patch })
  }

  #where(where: Where): Builder<R> {
    return this.#with({ wheres: [...this.#state.wheres, where] })
  }

  #compare(bool: 'and' | 'or', column: string, operatorOrValue: Operator | DbValue, value?: DbValue): Builder<R> {
    if (arguments.length === 3 || value === undefined) return this.#where({ kind: 'compare', bool, column, operator: '=', value: operatorOrValue as DbValue })
    if (typeof operatorOrValue !== 'string' || !OPERATORS.has(operatorOrValue)) throw invalid(`"${String(operatorOrValue)}" is not a supported operator.`)
    return this.#where({ kind: 'compare', bool, column, operator: operatorOrValue as Operator, value })
  }

  select(...columns: readonly string[]): QueryBuilder<R> {
    return this.#with({ columns })
  }

  where(column: string, operatorOrValue: Operator | DbValue, value?: DbValue): QueryBuilder<R> {
    return value === undefined ? this.#compare('and', column, operatorOrValue) : this.#compare('and', column, operatorOrValue, value)
  }

  orWhere(column: string, operatorOrValue: Operator | DbValue, value?: DbValue): QueryBuilder<R> {
    return value === undefined ? this.#compare('or', column, operatorOrValue) : this.#compare('or', column, operatorOrValue, value)
  }

  whereIn(column: string, values: readonly DbValue[]): QueryBuilder<R> {
    return this.#where({ kind: 'in', bool: 'and', column, values: [...values], not: false })
  }

  whereNotIn(column: string, values: readonly DbValue[]): QueryBuilder<R> {
    return this.#where({ kind: 'in', bool: 'and', column, values: [...values], not: true })
  }

  whereNull(column: string): QueryBuilder<R> {
    return this.#where({ kind: 'null', bool: 'and', column, not: false })
  }

  whereNotNull(column: string): QueryBuilder<R> {
    return this.#where({ kind: 'null', bool: 'and', column, not: true })
  }

  whereBetween(column: string, range: readonly [DbValue, DbValue]): QueryBuilder<R> {
    return this.#where({ kind: 'between', bool: 'and', column, range: [range[0], range[1]] })
  }

  whereGroup(build: (group: QueryBuilder<R>) => QueryBuilder<R>): QueryBuilder<R> {
    const inner = build(new Builder<R>(this.#runner, { ...EMPTY, table: this.#state.table }))
    if (!(inner instanceof Builder)) throw invalid('whereGroup must return the builder it was given.')
    return this.#where({ kind: 'group', bool: 'and', wheres: inner.#state.wheres })
  }

  whereRaw(sql: string, bindings: readonly DbValue[] = []): QueryBuilder<R> {
    return this.#where({ kind: 'raw', bool: 'and', sql, bindings: [...bindings] })
  }

  #join(type: 'inner' | 'left', table: string, conditions: readonly JoinCondition[]): QueryBuilder<R> {
    if (conditions.length === 0) throw invalid('A join needs at least one condition.')
    const on = conditions.map(([left, operator, right]) => {
      if (!JOIN_OPERATORS.has(operator)) throw invalid(`"${operator}" is not a supported join operator.`)
      return { left, operator, right }
    })
    return this.#with({ joins: [...this.#state.joins, { type, table, on }] })
  }

  /** The four-argument form joins on one condition; the list form ANDs several. */
  #joinArgs(type: 'inner' | 'left', table: string, leftOrOn: string | readonly JoinCondition[], operator?: string, right?: string): QueryBuilder<R> {
    if (typeof leftOrOn !== 'string') return this.#join(type, table, leftOrOn)
    if (typeof right !== 'string') throw invalid('A join needs a right column.')
    return this.#join(type, table, [[leftOrOn, operator as JoinOperator, right]])
  }

  join(table: string, left: string, operator: JoinOperator, right: string): QueryBuilder<R>
  join(table: string, on: readonly JoinCondition[]): QueryBuilder<R>
  join(table: string, leftOrOn: string | readonly JoinCondition[], operator?: JoinOperator, right?: string): QueryBuilder<R> {
    return this.#joinArgs('inner', table, leftOrOn, operator, right)
  }

  leftJoin(table: string, left: string, operator: JoinOperator, right: string): QueryBuilder<R>
  leftJoin(table: string, on: readonly JoinCondition[]): QueryBuilder<R>
  leftJoin(table: string, leftOrOn: string | readonly JoinCondition[], operator?: JoinOperator, right?: string): QueryBuilder<R> {
    return this.#joinArgs('left', table, leftOrOn, operator, right)
  }

  orderBy(column: string, direction: Direction = 'asc'): QueryBuilder<R> {
    if (direction !== 'asc' && direction !== 'desc') throw invalid(`"${String(direction)}" is not asc or desc.`)
    return this.#with({ orders: [...this.#state.orders, { column, direction }] })
  }

  groupBy(...columns: readonly string[]): QueryBuilder<R> {
    return this.#with({ groups: [...this.#state.groups, ...columns] })
  }

  limit(count: number): QueryBuilder<R> {
    return this.#with({ limit: assertCount('limit', count) })
  }

  offset(count: number): QueryBuilder<R> {
    return this.#with({ offset: assertCount('offset', count) })
  }

  orderByVectorDistance(column: string, vector: readonly number[], options: { readonly metric?: VectorMetric; readonly direction?: Direction } = {}): QueryBuilder<R> {
    const direction = options.direction ?? 'asc'
    if (direction !== 'asc' && direction !== 'desc') throw invalid(`"${String(direction)}" is not asc or desc.`)
    const metric = vectorMetric(this.#runner.dialect, options.metric)
    return this.#with({ vectorOrders: [...this.#state.vectorOrders, { column, vector: [...vector], metric, direction }] })
  }

  whereVectorDistance(column: string, vector: readonly number[], operator: '<' | '<=' | '>' | '>=', max: number, options: { readonly metric?: VectorMetric } = {}): QueryBuilder<R> {
    if (!VECTOR_COMPARISONS.has(operator)) throw invalid(`"${String(operator)}" is not a supported vector comparison.`)
    if (!Number.isFinite(max)) throw invalid('whereVectorDistance() needs a finite max distance.')
    const metric = vectorMetric(this.#runner.dialect, options.metric)
    return this.#where({ kind: 'vectorDistance', bool: 'and', column, vector: [...vector], metric, operator, max })
  }

  forUpdate(options: RowLockOptions = {}): QueryBuilder<R> {
    return this.#lock('update', options)
  }

  forShare(options: RowLockOptions = {}): QueryBuilder<R> {
    return this.#lock('share', options)
  }

  #lock(mode: RowLockMode, options: RowLockOptions): Builder<R> {
    if (options.skipLocked === true && options.noWait === true) throw invalid('forUpdate()/forShare() takes skipLocked or noWait, not both.')
    if (this.#runner.dialect.rowLock === undefined) throw notSupported(this.#runner.dialect.name, `${mode === 'update' ? 'forUpdate()' : 'forShare()'} (row locks)`)
    return this.#with({ lock: { mode, options } })
  }

  // ── compilation ──────────────────────────────────────────────────────────────

  #compileSelect(state: State, extraWheres: readonly Where[] = []): CompiledQuery {
    const dialect = this.#runner.dialect
    const q = (name: string): string => dialect.quoteIdentifier(name)
    const bindings = new Bindings(dialect)
    const columns = state.columns.length === 0 ? '*' : state.columns.map(q).join(', ')
    let sql = `select ${columns} from ${q(state.table)}`
    for (const join of state.joins) sql += ` ${join.type === 'left' ? 'left join' : 'inner join'} ${q(join.table)} on ${join.on.map((condition) => `${q(condition.left)} ${condition.operator} ${q(condition.right)}`).join(' and ')}`
    const wheres = extraWheres.length === 0 ? state.wheres : [{ kind: 'group' as const, bool: 'and' as const, wheres: state.wheres }, ...extraWheres]
    const where = compileWheres(wheres, dialect, bindings)
    if (where !== '') sql += ` where ${where}`
    if (state.groups.length > 0) sql += ` group by ${state.groups.map(q).join(', ')}`
    // Ordering bindings are added here, after the WHERE bindings, in the order the placeholders appear.
    const orderParts = [
      ...state.orders.map((order) => `${q(order.column)} ${order.direction}`),
      ...state.vectorOrders.map((order) => `${q(order.column)} ${VECTOR_OPERATORS[order.metric]} ${vectorParameter(bindings, order.vector)} ${order.direction}`),
    ]
    if (orderParts.length > 0) sql += ` order by ${orderParts.join(', ')}`
    if (dialect.paginate !== undefined) {
      if (state.limit !== undefined || state.offset !== undefined) sql = dialect.paginate(sql, state.limit, state.offset, (value) => bindings.add(value), state.orders.length > 0)
    } else {
      if (state.limit !== undefined) sql += ` limit ${bindings.add(state.limit)}`
      if (state.offset !== undefined) {
        // MySQL and SQLite need a LIMIT before OFFSET.
        if (state.limit === undefined && dialect.name !== 'postgres') sql += ` limit ${dialect.name === 'mysql' ? '18446744073709551615' : '-1'}`
        sql += ` offset ${bindings.add(state.offset)}`
      }
    }
    // A row lock comes last: both engines place FOR UPDATE after LIMIT and OFFSET.
    if (state.lock !== undefined && dialect.rowLock !== undefined) sql += dialect.rowLock(state.lock.mode, state.lock.options)
    return { sql, bindings: bindings.values }
  }

  toSQL(): CompiledQuery {
    return this.#compileSelect(this.#state)
  }

  async get(options?: QueryOptions): Promise<readonly R[]> {
    const { sql, bindings } = this.toSQL()
    return (await this.#runner.query<R>(sql, bindings, options)).rows
  }

  async first(options?: QueryOptions): Promise<R | undefined> {
    const rows = await this.#with({ limit: 1 }).get(options)
    return rows[0]
  }

  async firstOrFail(options?: QueryOptions): Promise<R> {
    const row = await this.first(options)
    if (row === undefined) throw new FactoriaError('FCT_E073', `No row in "${this.#state.table}" matches the query.`, { expose: true })
    return row
  }

  async count(options?: QueryOptions): Promise<number> {
    const dialect = this.#runner.dialect
    const inner = this.#compileSelect({ ...this.#state, orders: [], vectorOrders: [], limit: undefined, offset: undefined, lock: undefined, columns: this.#state.groups.length > 0 ? this.#state.groups : this.#state.columns })
    // Counting over a subquery keeps GROUP BY, joins and DISTINCT semantics exact.
    const alias = dialect.subqueryAlias?.(dialect.quoteIdentifier('fct_count')) ?? `as ${dialect.quoteIdentifier('fct_count')}`
    const sql = `select count(*) as ${dialect.quoteIdentifier('aggregate')} from (${inner.sql}) ${alias}`
    const row = (await this.#runner.query(sql, inner.bindings, options)).rows[0]
    return Number(row?.aggregate ?? 0)
  }

  async paginate(page: number, perPage: number, options?: QueryOptions): Promise<Page<R>> {
    assertCount('page', page, 1)
    assertCount('perPage', perPage, 1)
    const total = await this.count(options)
    const data = await this.#with({ limit: perPage, offset: (page - 1) * perPage }).get(options)
    return { data, page, perPage, total, lastPage: Math.max(1, Math.ceil(total / perPage)) }
  }

  async cursorPaginate(perPage: number, cursor?: string | null, options?: QueryOptions): Promise<CursorPage<R>> {
    assertCount('perPage', perPage, 1)
    const orders = this.#state.orders
    if (orders.length === 0) throw invalid('cursorPaginate needs at least one orderBy(); end with a unique column such as the primary key.')
    if (this.#state.vectorOrders.length > 0) throw invalid('cursorPaginate() cannot be combined with orderByVectorDistance().')
    let extra: Where[] = []
    if (cursor !== undefined && cursor !== null) {
      const values = decodeCursor(cursor, orders.length)
      // Keyset condition for mixed directions: (a > ?) or (a = ? and b > ?) or …
      const branches: Where[] = orders.map((order, index) => ({
        kind: 'group',
        bool: 'or',
        wheres: [
          ...orders.slice(0, index).map((previous, position): Where => ({ kind: 'compare', bool: 'and', column: previous.column, operator: '=', value: values[position] as DbValue })),
          { kind: 'compare', bool: 'and', column: order.column, operator: order.direction === 'asc' ? '>' : '<', value: values[index] as DbValue },
        ],
      }))
      extra = [{ kind: 'group', bool: 'and', wheres: branches }]
    }
    const { sql, bindings } = this.#compileSelect({ ...this.#state, limit: perPage + 1, offset: undefined }, extra)
    const rows = (await this.#runner.query<R>(sql, bindings, options)).rows
    const data = rows.slice(0, perPage)
    const last = data.at(-1)
    const next = rows.length > perPage && last !== undefined ? encodeCursor(orders.map((order) => (last[rowKey(order.column)] ?? null) as DbValue)) : null
    return { data, next }
  }

  stream(options?: QueryOptions): AsyncIterable<R> {
    const { sql, bindings } = this.toSQL()
    return this.#runner.stream<R>(sql, bindings, options)
  }

  chunkById(size: number, options: { readonly column?: string; readonly after?: DbValue } = {}): AsyncIterable<readonly R[]> {
    assertCount('size', size, 1)
    const { orders, limit, offset } = this.#state
    if (orders.length > 0 || this.#state.vectorOrders.length > 0 || limit !== undefined || offset !== undefined) throw invalid('chunkById() orders by the key itself, so it cannot be combined with orderBy(), limit() or offset().')
    const column = options.column ?? 'id'
    const key = rowKey(column)
    const runner = this.#runner
    const compile = (after: DbValue | undefined) => this.#compileSelect({ ...this.#state, orders: [{ column, direction: 'asc' }], limit: size, offset: undefined }, after === undefined ? [] : [{ kind: 'compare', bool: 'and', column, operator: '>', value: after }])
    return (async function* () {
      let after = options.after
      for (;;) {
        const { sql, bindings } = compile(after)
        const rows = (await runner.query<R>(sql, bindings)).rows
        if (rows.length > 0) yield rows
        if (rows.length < size) return
        const next = rows.at(-1)![key]
        if (next === undefined) throw invalid(`chunkById() needs the "${key}" column in the selected rows.`)
        after = next
      }
    })()
  }

  min(column: string, options?: QueryOptions): Promise<DbValue | null> {
    return this.#aggregate('min', column, options)
  }

  max(column: string, options?: QueryOptions): Promise<DbValue | null> {
    return this.#aggregate('max', column, options)
  }

  sum(column: string, options?: QueryOptions): Promise<DbValue | null> {
    return this.#aggregate('sum', column, options)
  }

  /** Runs the aggregate over the filtered rows, like count(): the column is selected in a subquery. */
  async #aggregate(fn: 'min' | 'max' | 'sum', column: string, options?: QueryOptions): Promise<DbValue | null> {
    if (this.#state.groups.length > 0) throw invalid(`${fn}() returns one value, so it cannot be combined with groupBy().`)
    const dialect = this.#runner.dialect
    const inner = this.#compileSelect({ ...this.#state, orders: [], vectorOrders: [], limit: undefined, offset: undefined, lock: undefined, columns: [column] })
    const alias = dialect.subqueryAlias?.(dialect.quoteIdentifier('fct_agg')) ?? `as ${dialect.quoteIdentifier('fct_agg')}`
    const sql = `select ${fn}(${dialect.quoteIdentifier(rowKey(column))}) as ${dialect.quoteIdentifier('aggregate')} from (${inner.sql}) ${alias}`
    const row = (await this.#runner.query(sql, inner.bindings, options)).rows[0]
    return (row?.aggregate ?? null) as DbValue | null
  }

  // ── writes ───────────────────────────────────────────────────────────────────

  async insert(values: Readonly<Record<string, DbValue>> | readonly Readonly<Record<string, DbValue>>[], options?: QueryOptions): Promise<QueryResult> {
    const dialect = this.#runner.dialect
    const rows = Array.isArray(values) ? values : [values as Readonly<Record<string, DbValue>>]
    if (rows.length === 0) return { rows: [], rowCount: 0, insertId: undefined }
    const columns = Object.keys(rows[0] as object)
    if (columns.length === 0) throw invalid('insert needs at least one column.')
    for (const row of rows) {
      const keys = Object.keys(row)
      if (keys.length !== columns.length || keys.some((key) => !columns.includes(key))) throw invalid('Every inserted row must have the same columns.')
    }
    const bindings = new Bindings(dialect)
    const tuples = rows.map((row) => `(${columns.map((column) => bindings.add(row[column] as DbValue)).join(', ')})`)
    const q = (name: string): string => dialect.quoteIdentifier(name)
    let sql: string
    if (dialect.compileInsert !== undefined) sql = dialect.compileInsert(q(this.#state.table), columns.map(q), tuples)
    else {
      sql = `insert into ${q(this.#state.table)} (${columns.map(q).join(', ')}) values ${tuples.join(', ')}`
      if (dialect.supportsReturning) sql += ' returning *'
    }
    const result = await this.#runner.query(sql, bindings.values, options)
    return dialect.supportsReturning ? { rows: result.rows, rowCount: result.rows.length, insertId: result.insertId } : result
  }

  async upsert(values: readonly Readonly<Record<string, DbValue>>[], options: { readonly uniqueBy: readonly string[]; readonly update?: readonly string[]; readonly chunkSize?: number }, queryOptions?: QueryOptions): Promise<number> {
    const dialect = this.#runner.dialect
    assertUpsertDialect(dialect)
    const chunkSize = assertCount('chunkSize', options.chunkSize ?? 500, 1)
    if (options.uniqueBy.length === 0) throw invalid('upsert needs at least one uniqueBy column.')
    if (values.length === 0) return 0
    const columns = this.#columnsOf(values, 'upsert')
    const update = options.update ?? columns.filter((column) => !options.uniqueBy.includes(column))
    for (const column of [...options.uniqueBy, ...update]) if (!columns.includes(column)) throw invalid(`upsert column "${column}" is missing from the rows.`)
    let affected = 0
    for (let start = 0; start < values.length; start += chunkSize) {
      const chunk = values.slice(start, start + chunkSize)
      const { sql, bindings } = compileUpsert(dialect, this.#state.table, columns, chunk.map((row) => columns.map((column) => row[column] as DbValue)), options.uniqueBy, update)
      affected += (await this.#runner.query(sql, bindings, queryOptions)).rowCount
    }
    return affected
  }

  async insertOrIgnore(values: readonly Readonly<Record<string, DbValue>>[], options?: QueryOptions): Promise<number> {
    const dialect = this.#runner.dialect
    if (values.length === 0) return 0
    const columns = this.#columnsOf(values, 'insertOrIgnore')
    let affected = 0
    for (let start = 0; start < values.length; start += 500) {
      const chunk = values.slice(start, start + 500)
      const { sql, bindings } = compileInsertOrIgnore(dialect, this.#state.table, columns, chunk.map((row) => columns.map((column) => row[column] as DbValue)))
      affected += (await this.#runner.query(sql, bindings, options)).rowCount
    }
    return affected
  }

  /** The column names of `rows`, which must all have the same ones (as insert() requires). */
  #columnsOf(rows: readonly Readonly<Record<string, DbValue>>[], action: string): string[] {
    const columns = Object.keys(rows[0] as object)
    if (columns.length === 0) throw invalid(`${action} needs at least one column.`)
    for (const row of rows) {
      const keys = Object.keys(row)
      if (keys.length !== columns.length || keys.some((key) => !columns.includes(key))) throw invalid('Every inserted row must have the same columns.')
    }
    return columns
  }

  #requireWhere(action: string): void {
    if (this.#state.wheres.length === 0) {
      throw new FactoriaError('FCT_E074', `${action}() on "${this.#state.table}" has no where() condition and would change every row. Add a where(), or use rawQuery() on purpose.`)
    }
  }

  async update(values: Readonly<Record<string, DbValue>>, options?: QueryOptions): Promise<number> {
    this.#requireWhere('update')
    const dialect = this.#runner.dialect
    const columns = Object.keys(values)
    if (columns.length === 0) throw invalid('update needs at least one column.')
    const bindings = new Bindings(dialect)
    const sets = columns.map((column) => `${dialect.quoteIdentifier(column)} = ${bindings.add(values[column] as DbValue)}`).join(', ')
    const sql = `update ${dialect.quoteIdentifier(this.#state.table)} set ${sets} where ${compileWheres(this.#state.wheres, dialect, bindings)}`
    return (await this.#runner.query(sql, bindings.values, options)).rowCount
  }

  async delete(options?: QueryOptions): Promise<number> {
    this.#requireWhere('delete')
    const dialect = this.#runner.dialect
    const bindings = new Bindings(dialect)
    const sql = `delete from ${dialect.quoteIdentifier(this.#state.table)} where ${compileWheres(this.#state.wheres, dialect, bindings)}`
    return (await this.#runner.query(sql, bindings.values, options)).rowCount
  }
}

const EMPTY: State = { table: '', columns: [], wheres: [], joins: [], orders: [], groups: [], limit: undefined, offset: undefined, lock: undefined, vectorOrders: [] }

/** A new immutable query builder for `table`, running through `runner`. */
export function createQueryBuilder<R extends Row = Row>(runner: Runner, table: string): QueryBuilder<R> {
  // Validate the table name now so a bad identifier fails before any query runs.
  runner.dialect.quoteIdentifier(table)
  return new Builder<R>(runner, { ...EMPTY, table })
}
