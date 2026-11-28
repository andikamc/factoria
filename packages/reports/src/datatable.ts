/**
 * Server-side datatable protocol (DataTables style). Only declared columns are searched or ordered;
 * the primary key is appended so paging is stable; search text is bound with `like ? escape '!'`.
 */
import type { DbValue, Dialect, QueryBuilder, Row } from '@factoria-js/database'
import type { DatatableOptions, DatatableRequest, DatatableResponse, FilterSet } from './contracts.ts'
import { applyParsed, parseFilters } from './filters.ts'
import { likeCondition, likeValue, rowKey, scoped, unknownField } from './util.ts'
import { FactoriaError } from '@factoria-js/core'

export interface DatatableSource {
  /** The rows: a query builder with joins and selects, but no where() conditions (put those in `scope`). */
  readonly query: QueryBuilder
  readonly dialect: Dialect
  /**
   * The same rows on the base table alone, without joins (for `fastCount`): counts run here,
   * with the same scope, filters and search, so a join that multiplies rows cannot inflate them.
   */
  readonly countQuery?: QueryBuilder
  /**
   * Row rules (tenant, owner, sharing): applied as ONE group to `query`, `countQuery` and the prefetch query,
   * so filters and search narrow every branch of an `orWhere` here. `recordsTotal` counts the scoped rows.
   */
  readonly scope?: (query: QueryBuilder) => QueryBuilder
  /** Declared filters applied to both queries, with `filterInput` from the request. */
  readonly filters?: FilterSet
  readonly filterInput?: Readonly<Record<string, unknown>>
}

export function toInt(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isInteger(number) ? number : fallback
}

export function bad(detail: string, pointer: string): FactoriaError {
  return new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer, detail }] })
}

/** The paging window of a request: draw echoed, start ≥ 0, length capped at `maxLength` (length < 1 means the cap). */
export function pageWindow(request: DatatableRequest, maxLength: number): { draw: number; start: number; length: number } {
  const draw = toInt(request.draw, 0)
  const start = Math.max(0, toInt(request.start, 0))
  const asked = toInt(request.length, maxLength)
  const length = asked < 1 ? maxLength : Math.min(asked, maxLength)
  if (start > 10_000_000) throw bad('start is too large', '#/start')
  return { draw, start, length }
}

/**
 * Answers one datatable request: `{ draw, recordsTotal, recordsFiltered, data }`.
 * Unknown or non-orderable order columns throw FCT_E128 (400); `length` is capped at `maxLength`.
 */
export async function datatable(source: DatatableSource, options: DatatableOptions, request: DatatableRequest): Promise<DatatableResponse> {
  const { dialect } = source
  const keys = Object.keys(options.columns)
  const columnOf = (key: string): string => options.columns[key]?.column ?? key
  const primaryKey = options.primaryKey ?? 'id'
  const maxLength = options.maxLength ?? 100

  const { draw, start, length } = pageWindow(request, maxLength)

  // `columns[i].data` names the key behind index i; without a string there, the declared key at position i is used.
  const indexKeys: (string | undefined)[] = request.columns === undefined ? keys : request.columns.map((column, index) => (typeof column.data === 'string' ? column.data : keys[index]))
  const orders: (readonly [string, 'asc' | 'desc'])[] = []
  for (const [index, order] of (request.order ?? []).entries()) {
    // A string that is not an integer names a declared key; integers and numbers are positions, as before.
    const named = typeof order.column === 'string' && !Number.isInteger(Number(order.column))
    const key = named ? String(order.column) : indexKeys[toInt(order.column, -1)]
    if (key === undefined || !Object.hasOwn(options.columns, key)) throw unknownField(`Order column ${String(order.column)} is not a declared column.`, String(key ?? order.column), keys)
    if (options.columns[key]!.orderable !== true) throw unknownField(`Column "${key}" is not orderable.`, key, keys.filter((candidate) => options.columns[candidate]!.orderable === true))
    const dir = order.dir === undefined ? 'asc' : String(order.dir).toLowerCase()
    if (dir !== 'asc' && dir !== 'desc') throw bad('dir must be asc or desc', `#/order/${index}/dir`)
    orders.push([columnOf(key), dir])
  }
  if (orders.length === 0) {
    for (const [key, dir] of options.defaultOrder ?? []) {
      if (!Object.hasOwn(options.columns, key)) throw unknownField(`Default order column "${key}" is not declared.`, key, keys)
      orders.push([columnOf(key), dir])
    }
  }
  if (!orders.some(([column]) => column === primaryKey)) orders.push([primaryKey, 'asc'])

  // `search` is the DataTables object or a plain string; `columns[i].search` narrows individual searchable columns.
  const searchText = typeof request.search === 'string' ? request.search : request.search?.value
  const searchValue = typeof searchText === 'string' ? searchText.trim() : ''
  if (searchValue.length > 200) throw bad('search is longer than 200 characters', '#/search/value')
  const columnSearches: (readonly [string, string])[] = []
  for (const [index, column] of (request.columns ?? []).entries()) {
    const raw = typeof column.search === 'string' ? column.search : column.search?.value
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (value === '') continue
    if (value.length > 200) throw bad('search is longer than 200 characters', `#/columns/${index}/search/value`)
    const key = indexKeys[index]
    if (key === undefined || !Object.hasOwn(options.columns, key)) {
      throw unknownField(`Search column ${String(column.data ?? index)} is not a declared column.`, String(key ?? column.data ?? index), keys)
    }
    if (options.columns[key]!.searchable !== true) {
      throw unknownField(`Column "${key}" is not searchable.`, key, keys.filter((candidate) => options.columns[candidate]!.searchable === true))
    }
    columnSearches.push([columnOf(key), value])
  }
  const searchable = keys.filter((key) => options.columns[key]!.searchable === true).map(columnOf)
  const search = (query: QueryBuilder): QueryBuilder => {
    let current = query
    if (searchValue !== '' && searchable.length > 0) {
      const condition = searchable.map((column) => likeCondition(dialect, column)).join(' or ')
      current = current.whereRaw(condition, searchable.map(() => likeValue(searchValue)))
    }
    for (const [column, value] of columnSearches) {
      current = current.whereRaw(likeCondition(dialect, column), [likeValue(value)])
    }
    return current
  }
  const parsed = source.filters === undefined ? [] : await parseFilters(source.filters, source.filterInput)
  const filtered = (query: QueryBuilder): QueryBuilder => search(source.filters === undefined ? query : applyParsed(source.filters, query, parsed, dialect))

  if (options.fastCount === true && source.countQuery === undefined) throw new FactoriaError('FCT_E082', 'datatable fastCount needs countQuery: the same rows on the base table, without joins.')
  // Every query starts from the scope as one group; filters and search are ANDed outside it.
  const base = scoped(source.query, source.scope, 'datatable query')
  const counter = options.fastCount === true ? scoped(source.countQuery!, source.scope, 'datatable countQuery') : base
  const [recordsTotal, recordsFiltered] = await Promise.all([counter.count(), filtered(counter).count()])

  const ordered = orders.reduce((query, [column, dir]) => query.orderBy(column, dir), filtered(base))
  let rows: readonly Row[]
  if (options.prefetchIds === true) {
    // Page of keys first (narrow, index-only on most engines), then the full rows for those keys.
    const keyRows = await ordered.select(primaryKey).limit(length).offset(start).get()
    const ids = [...new Map(keyRows.map((row) => [String(row[rowKey(primaryKey)]), row[rowKey(primaryKey)] as DbValue])).values()]
    if (ids.length === 0) rows = []
    else {
      // The second query is scoped too: an id list never widens what the scope allows.
      const fetched = await base.whereIn(primaryKey, ids).get()
      const byId = new Map(fetched.map((row) => [String(row[rowKey(primaryKey)]), row]))
      rows = ids.map((id) => byId.get(String(id))).filter((row): row is Row => row !== undefined)
    }
  } else {
    rows = await ordered.limit(length).offset(start).get()
  }
  const map = options.map ?? ((row: Row) => Object.fromEntries(keys.map((key) => [key, row[rowKey(columnOf(key))] ?? null])))
  return { draw, recordsTotal, recordsFiltered, data: rows.map(map) }
}

/** Cold and hot datatable sources for {@link tieredDatatable}. */
export interface TieredDatatableSource {
  /** Primary (cold/archive) datatable source, queried first. */
  readonly cold: DatatableSource
  /** Fallback (hot/live) datatable source, queried when `cold` has no rows and `coldHas(request)` is false. */
  readonly hot: DatatableSource
  /**
   * Returns `true` when the cold tier covers the range requested by `request`, so an empty cold result stands
   * without querying `hot`. When `false`, {@link tieredDatatable} falls back to `hot`.
   */
  readonly coldHas: (request: DatatableRequest) => boolean | Promise<boolean>
}

/** Response from {@link tieredDatatable}, tagged with the tier that answered. */
export interface TieredDatatableResponse<T = unknown> extends DatatableResponse<T> {
  /** Which tier supplied the rows (`'cold'` or `'hot'`). */
  readonly tier: 'cold' | 'hot'
}

/**
 * Answers one DataTables request across a cold/hot pair: queries `cold` first and, when `cold` returns no
 * rows and `coldHas(request)` is `false`, answers from `hot`.
 */
export async function tieredDatatable(source: TieredDatatableSource, options: DatatableOptions, request: DatatableRequest): Promise<TieredDatatableResponse> {
  const coldResult = await datatable(source.cold, options, request)
  if (coldResult.data.length > 0 || (await source.coldHas(request))) {
    return { ...coldResult, tier: 'cold' }
  }
  const hotResult = await datatable(source.hot, options, request)
  return { ...hotResult, tier: 'hot' }
}
