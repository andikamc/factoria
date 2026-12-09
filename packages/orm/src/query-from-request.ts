import { FactoriaError } from '@factoria-js/core'

/** The query methods the request parser calls. The ORM `Query` satisfies it. */
export interface RequestQuery<Q> {
  where(attribute: string, operatorOrValue: unknown, value?: unknown): Q
  whereIn(attribute: string, values: readonly unknown[]): Q
  whereContains(attribute: string, text: string, options?: { readonly mode?: 'contains' | 'startsWith' | 'endsWith' }): Q
  orderBy(attribute: string, direction?: 'asc' | 'desc'): Q
  select(...attributes: readonly string[]): Q
  with(...relations: readonly string[]): Q
}

/** A model class (its static `query()` entry point) or an existing ORM query. */
export type RequestSource<Q extends RequestQuery<Q>> = { readonly query: () => Q } | Q

/** The `ctx.query` of `@factoria-js/http`: bracket keys such as `filter[status]` arrive literally. */
export type RequestParams = Readonly<Record<string, string | string[]>>

/** A filter that matches a column: `exact` for equality (comma lists and repeats become `in`), `range` for `from,to`, `partial` for literal text search. */
export interface ColumnFilter {
  readonly kind: 'exact' | 'range' | 'partial'
  /** The request name, as in `filter[<name>]`. */
  readonly name: string
  /** The model attribute the condition is written against. Never taken from the request. */
  readonly column: string
}

/** A filter whose condition is written by the caller. The request value is passed to it unchanged. */
export interface ScopeFilter<Q> {
  readonly kind: 'scope'
  readonly name: string
  readonly apply: (query: Q, value: string | string[]) => Q
}

/** One allowed filter. */
export type FilterSpec<Q> = ColumnFilter | ScopeFilter<Q>

/** Allow-lists and limits for {@link queryFromRequest}. Names not listed are refused with `FCT_E157`. */
export interface QueryFromRequestOptions<Q> {
  /** Allowed filters. A plain string is an exact-match filter on the attribute of the same name. */
  readonly allowedFilters: readonly (string | FilterSpec<Q>)[]
  /** Attributes that `sort` may name. Each may be sorted ascending (`name`) or descending (`-name`). */
  readonly allowedSorts?: readonly string[]
  /** Sort applied when the request has no `sort`, in the same syntax as the parameter, e.g. `-createdAt`. */
  readonly defaultSort?: string
  /** Relations that `include` may name, e.g. `posts` or `posts.comments`. */
  readonly allowedIncludes?: readonly string[]
  /**
   * Attributes that `fields[<resource>]=a,b` (or `fields=a,b`) may select. Names not listed are refused with
   * `FCT_E157`. Without this option `fields` is not read.
   */
  readonly allowedFields?: readonly string[]
  /** The resource name in `fields[<resource>]`, e.g. the table name. Without it only the plain `fields=` key is read. */
  readonly resource?: string
  /** Most relations one request may include. More is refused with `FCT_E157`. */
  readonly maxIncludes?: number
}

const FILTER_KEY = /^filter\[(.*)\]$/s

/** Exact-match filter on `column` (default: the same name). `filter[name]=a,b` becomes `in (a, b)`. */
export function exact(name: string, column: string = name): ColumnFilter {
  return { kind: 'exact', name, column }
}

/** Range filter on `column`: `filter[created]=from,to`. Either side may be empty for an open range. */
export function range(name: string, column: string = name): ColumnFilter {
  return { kind: 'range', name, column }
}

/** Literal text search on `column`: `filter[name]=text` matches rows containing it. `%` and `_` match themselves. */
export function partial(name: string, column: string = name): ColumnFilter {
  return { kind: 'partial', name, column }
}

/** A filter whose condition the caller writes, e.g. `scope('active', (q, value) => q.where('active', value === 'true'))`. */
export function scope<Q>(name: string, apply: (query: Q, value: string | string[]) => Q): ScopeFilter<Q> {
  return { kind: 'scope', name, apply }
}

function listOf(value: string | string[] | undefined): string[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

function tokensOf(values: readonly string[]): string[] {
  return values
    .flatMap((value) => value.split(','))
    .map((token) => token.trim())
    .filter((token) => token !== '')
}

function sortsOf(tokens: readonly string[]): { readonly column: string; readonly direction: 'asc' | 'desc' }[] {
  return tokens.map((token) => (token.startsWith('-') ? { column: token.slice(1), direction: 'desc' as const } : { column: token, direction: 'asc' as const }))
}

/** The fields a request names: `fields=a,b`, and `fields[<resource>]=a,b` when the resource is given. */
function fieldsOf(query: RequestParams, resource: string | undefined): string[] {
  const named = resource === undefined ? [] : listOf(query[`fields[${resource}]`])
  return tokensOf([...listOf(query.fields), ...named])
}

function isModelSource<Q extends RequestQuery<Q>>(source: RequestSource<Q>): source is { readonly query: () => Q } {
  return typeof (source as { readonly query?: unknown }).query === 'function'
}

function applyFilter<Q extends RequestQuery<Q>>(current: Q, spec: FilterSpec<Q>, value: string | string[]): Q {
  const items = listOf(value).filter((item) => item !== '')
  if (items.length === 0) return current
  if (spec.kind === 'scope') return spec.apply(current, value)
  if (spec.kind === 'partial') {
    if (items.length > 1) throw new FactoriaError('FCT_E042', `Filter "${spec.name}" takes one text value.`, { expose: true })
    return current.whereContains(spec.column, items[0]!)
  }
  if (spec.kind === 'range') {
    if (items.length > 1) throw new FactoriaError('FCT_E042', `Filter "${spec.name}" takes one range value: from,to.`, { expose: true })
    const [only = ''] = items
    const [from = '', to = ''] = only.split(',').map((part) => part.trim())
    let next = current
    if (from !== '') next = next.where(spec.column, '>=', from)
    if (to !== '') next = next.where(spec.column, '<=', to)
    return next
  }
  const values = tokensOf(items)
  const [first] = values
  if (first === undefined) return current
  return values.length === 1 ? current.where(spec.column, first) : current.whereIn(spec.column, values)
}

/**
 * Applies the request's `filter[...]`, `sort` and `include` to a model's query, refusing every name the
 * allow-lists do not list. Values are always bound parameters; column names come only from the options.
 * Any refused name throws one `FCT_E157` whose `meta` lists the refused `filters`, `sorts` and `includes`.
 * `fields[...]` and the other keys of `query` are not read.
 *
 * @example
 * const posts = await queryFromRequest(Post, ctx.query, {
 *   allowedFilters: ['title', exact('author', 'userId'), range('publishedOn')],
 *   allowedSorts: ['title', 'publishedOn'],
 *   defaultSort: '-publishedOn',
 *   allowedIncludes: ['author', 'comments'],
 * }).paginate(page, 20)
 */
export function queryFromRequest<Q extends RequestQuery<Q>>(source: RequestSource<Q>, query: RequestParams, options: QueryFromRequestOptions<Q>): Q {
  const filters = new Map<string, FilterSpec<Q>>()
  for (const entry of options.allowedFilters) {
    const spec: FilterSpec<Q> = typeof entry === 'string' ? exact(entry) : entry
    filters.set(spec.name, spec)
  }
  const sortNames = new Set(options.allowedSorts ?? [])
  const includeNames = new Set(options.allowedIncludes ?? [])

  const badFilters: string[] = []
  const requested: [FilterSpec<Q>, string | string[]][] = []
  for (const [key, value] of Object.entries(query)) {
    const match = FILTER_KEY.exec(key)
    if (match === null) continue
    const name = match[1] ?? ''
    const spec = filters.get(name)
    if (spec === undefined) badFilters.push(name)
    else requested.push([spec, value])
  }

  const sorts = sortsOf(tokensOf(listOf(query.sort)))
  const badSorts = sorts.map((sort) => sort.column).filter((column) => !sortNames.has(column))

  const includes = [...new Set(tokensOf(listOf(query.include)))]
  const badIncludes = includes.filter((include) => !includeNames.has(include))

  // `fields[<resource>]=a,b` or a plain `fields=a,b`; only read when allowedFields is set.
  const fields = options.allowedFields === undefined ? [] : [...new Set(fieldsOf(query, options.resource))]
  const fieldNames = new Set(options.allowedFields ?? [])
  const badFields = fields.filter((field) => !fieldNames.has(field))

  const meta: Record<string, string[]> = {}
  if (badFilters.length > 0) meta.filters = badFilters
  if (badSorts.length > 0) meta.sorts = badSorts
  if (badIncludes.length > 0) meta.includes = badIncludes
  if (badFields.length > 0) meta.fields = badFields
  const refused = Object.entries(meta).map(([kind, names]) => `${kind}: ${names.join(', ')}`)
  if (refused.length > 0) {
    throw new FactoriaError('FCT_E157', `Disallowed query parameters — ${refused.join('; ')}.`, { expose: true, meta })
  }
  if (options.maxIncludes !== undefined && includes.length > options.maxIncludes) {
    throw new FactoriaError('FCT_E157', `Too many includes: at most ${options.maxIncludes}.`, { expose: true, meta: { maxIncludes: options.maxIncludes } })
  }

  let current = isModelSource(source) ? source.query() : source
  for (const [spec, value] of requested) current = applyFilter(current, spec, value)
  const ordering = sorts.length > 0 ? sorts : sortsOf(tokensOf(options.defaultSort === undefined ? [] : [options.defaultSort]))
  for (const sort of ordering) current = current.orderBy(sort.column, sort.direction)
  if (includes.length > 0) current = current.with(...includes)
  if (fields.length > 0) current = current.select(...fields)
  return current
}
