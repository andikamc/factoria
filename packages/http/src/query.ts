/** A query value: `null`/`undefined` skip the key; arrays repeat it once per item; booleans are `'true'`/`'false'`. */
export type QueryRecord = Readonly<Record<string, string | number | boolean | readonly (string | number | boolean)[] | null | undefined>>

/** The string values one key contributes: none for `null`/`undefined`/`[]`, one per array item otherwise. */
function queryItems(value: string | number | boolean | readonly (string | number | boolean)[] | null | undefined): string[] {
  if (value === undefined || value === null) return []
  return typeof value === 'object' ? value.map(String) : [String(value)]
}

/**
 * Appends `query` to a path: `withQuery('/users', { page: 2, tag: ['a', 'b'] })` → `/users?page=2&tag=a&tag=b`.
 * An existing `?` gets `&`; a `#fragment` stays last. Returns `path` unchanged when nothing is added.
 */
export function withQuery(path: string, query: QueryRecord): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    for (const item of queryItems(value)) params.append(key, item)
  }
  const pairs = params.toString()
  if (pairs === '') return path
  const hashAt = path.indexOf('#')
  const base = hashAt === -1 ? path : path.slice(0, hashAt)
  const fragment = hashAt === -1 ? '' : path.slice(hashAt)
  const separator = !base.includes('?') ? '?' : base.endsWith('?') || base.endsWith('&') ? '' : '&'
  return `${base}${separator}${pairs}${fragment}`
}

/**
 * The current page's path with some query keys changed: `pageHref(ctx, { page: 3 })` keeps the other
 * parameters of `ctx.url`. A patched key replaces all its values; `null`/`undefined` removes the key.
 * Returns `pathname` plus the query, never the origin.
 */
export function pageHref(ctx: { readonly url: URL }, patch: QueryRecord): string {
  const params = new URLSearchParams(ctx.url.searchParams)
  for (const [key, value] of Object.entries(patch)) {
    const [first, ...rest] = queryItems(value)
    if (first === undefined) {
      params.delete(key)
      continue
    }
    params.set(key, first)
    for (const item of rest) params.append(key, item)
  }
  const pairs = params.toString()
  return pairs === '' ? ctx.url.pathname : `${ctx.url.pathname}?${pairs}`
}
