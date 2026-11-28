/**
 * DataTables and Select2 answers over a client SQL statement. Paging, search and ordering go through
 * `pageClientSql`, which validates every name and binds every value.
 */
import { pageClientSql } from '@factoria-js/database'
import type { Database, Row } from '@factoria-js/database'
import type { DatatableRequest, DatatableResponse } from './contracts.ts'
import { bad, pageWindow, toInt } from './datatable.ts'
import { unknownField } from './util.ts'

/** The columns a client may see, search and order in a client SQL statement. */
export interface SqlDatatableOptions {
  /** Columns the client may see, as plain identifiers (validated by `pageClientSql`). */
  readonly columns: readonly string[]
  /** Columns the search text is matched against. Default: `columns`. */
  readonly searchable?: readonly string[]
  /** Columns the client may order by. Default: `columns`. */
  readonly orderable?: readonly string[]
  /** Largest page. Default 100. */
  readonly maxLength?: number
}

/** The options of `lookupPage`: the columns searched, the order, and the page size. */
export interface LookupPageOptions {
  /** Columns the Select2 term is matched against, as plain identifiers. */
  readonly search: readonly string[]
  /** Column the results are ordered by, ascending. Default: no order. */
  readonly order?: string
  /** Results per page. Default 20, at most 100. */
  readonly pageSize?: number
}

/** One Select2 page: the rows, whether another page follows, and the unpaged count of matches. */
export interface LookupPage {
  readonly results: readonly Row[]
  readonly more: boolean
  readonly total: number
}

/** Request of `lookupPage`: the Select2 search term and the 1-based page. */
export interface LookupRequest {
  readonly term?: string
  readonly page?: number
}

/**
 * Answers one DataTables request over `sql`: `{ draw, recordsTotal, recordsFiltered, data }`. Only declared
 * `orderable` columns may be ordered (FCT_E128); names and values are checked and bound by `pageClientSql`.
 * No filters in this version: put row rules in the SQL itself.
 */
export async function sqlDatatable(db: Database, sql: string, options: SqlDatatableOptions, request: DatatableRequest): Promise<DatatableResponse<Row>> {
  const columns = options.columns
  const searchable = options.searchable ?? columns
  const orderable = options.orderable ?? columns
  const { draw, start, length } = pageWindow(request, options.maxLength ?? 100)

  const order: { column: string; dir: 'asc' | 'desc' }[] = []
  for (const [index, entry] of (request.order ?? []).entries()) {
    // An integer (or a number) is a position in `columns`; any other string is a column name.
    const named = typeof entry.column === 'string' && !Number.isInteger(Number(entry.column))
    const column = named ? String(entry.column) : columns[toInt(entry.column, -1)]
    if (column === undefined || !columns.includes(column)) throw unknownField(`Order column ${String(entry.column)} is not a declared column.`, String(column ?? entry.column), columns)
    if (!orderable.includes(column)) throw unknownField(`Column "${column}" is not orderable.`, column, orderable)
    const dir = entry.dir === undefined ? 'asc' : String(entry.dir).toLowerCase()
    if (dir !== 'asc' && dir !== 'desc') throw bad('dir must be asc or desc', `#/order/${index}/dir`)
    order.push({ column, dir })
  }

  // `search` is the DataTables object or a plain string.
  const searchText = typeof request.search === 'string' ? request.search : request.search?.value
  const value = typeof searchText === 'string' ? searchText.trim() : ''
  if (value.length > 200) throw bad('search is longer than 200 characters', '#/search/value')

  const page = await pageClientSql(db, sql, {
    search: { value, columns: searchable },
    order,
    offset: start,
    limit: length,
  })
  return { draw, recordsTotal: page.total, recordsFiltered: page.filtered, data: page.rows }
}

/**
 * One Select2 page over `sql`: `results`, `more` (another page follows) and `total` (all matches).
 * `page` below 1 or not an integer is page 1; `term` is trimmed, and an empty term searches nothing.
 */
export async function lookupPage(db: Database, sql: string, options: LookupPageOptions, request: LookupRequest): Promise<LookupPage> {
  const pageSize = Math.min(Math.max(options.pageSize ?? 20, 1), 100)
  const requested = request.page
  const page = requested !== undefined && Number.isInteger(requested) && requested >= 1 ? requested : 1
  const offset = (page - 1) * pageSize
  const value = typeof request.term === 'string' ? request.term.trim() : ''
  const result = await pageClientSql(db, sql, {
    search: { value, columns: options.search },
    order: options.order === undefined ? [] : [{ column: options.order, dir: 'asc' }],
    offset,
    limit: pageSize,
  })
  return { results: result.rows, more: offset + result.rows.length < result.filtered, total: result.filtered }
}
