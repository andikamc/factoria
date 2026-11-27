import { DEFAULT_PER_PAGE, MAX_PER_PAGE } from './contracts.ts'
import type { ResourceOptions } from './contracts.ts'

export interface ListParams {
  readonly page: number
  readonly perPage: number
  /** Attribute to sort by; only ever a member of `sortable`, else undefined. */
  readonly sort: string | undefined
  readonly direction: 'asc' | 'desc'
  /** Trimmed search text, or undefined when blank. */
  readonly search: string | undefined
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,9}$/.test(value)) return undefined
  const parsed = Number(value)
  return parsed >= 1 ? parsed : undefined
}

/**
 * Reads `page`, `sort`, `dir` and `q` from the query string. Page size comes from the resource only (never
 * the request) and is capped at {@link MAX_PER_PAGE}; a sort outside `sortable` is ignored.
 */
export function parseListParams(query: Readonly<Record<string, string | string[]>>, options: ResourceOptions): ListParams {
  const perPage = Math.min(Math.max(1, Math.trunc(options.perPage ?? DEFAULT_PER_PAGE)), MAX_PER_PAGE)
  const requested = first(query.sort)
  const sort = requested !== undefined && (options.sortable ?? []).includes(requested) ? requested : undefined
  const text = first(query.q)?.trim()
  return {
    page: positiveInt(first(query.page)) ?? 1,
    perPage,
    sort,
    direction: first(query.dir) === 'desc' ? 'desc' : 'asc',
    search: text === undefined || text === '' ? undefined : text.slice(0, 200),
  }
}

/** Query string for a list link that keeps the current sort and search. */
export function listHref(base: string, params: Pick<ListParams, 'sort' | 'direction' | 'search'>, page: number): string {
  const query = new URLSearchParams()
  if (params.search !== undefined) query.set('q', params.search)
  if (params.sort !== undefined) {
    query.set('sort', params.sort)
    query.set('dir', params.direction)
  }
  if (page > 1) query.set('page', String(page))
  const text = query.toString()
  return text === '' ? base : `${base}?${text}`
}
