/**
 * URL helpers: joining a base and a relative reference, reading and writing the query, and redacting the credentials
 * and secrets a log line must not carry.
 */

/**
 * Resolves `path` against `base` the way a browser does, keeping the base path when `path` is relative: `joinUrl(
 * '/api/v1', 'users')` → `/api/v1/users`. A `path` that starts with a scheme or `//` replaces the base entirely,
 * which is what `URL` already does.
 */
export function joinUrl(base: string, path: string): string {
  const trimmed = path.replace(/^\/+/, '')
  const root = base.endsWith('/') ? base : `${base}/`
  const resolved = new URL(trimmed, root.startsWith('/') ? `http://placeholder${root}` : root)
  return base.startsWith('/') ? `${resolved.pathname}${resolved.search}${resolved.hash}` : resolved.href
}

/** The query parameters of a URL as a plain object; a repeated key becomes the last value. */
export function queryParams(url: string | URL): Record<string, string> {
  const parsed = typeof url === 'string' ? new URL(url, 'http://placeholder') : url
  const result: Record<string, string> = {}
  for (const [key, value] of parsed.searchParams) result[key] = value
  return result
}

/**
 * The same URL with parameters added or replaced; a `null` or `undefined` value removes the key. The input is not
 * changed. A relative input stays relative.
 */
export function withQuery(url: string, params: Record<string, string | number | boolean | null | undefined>): string {
  const absolute = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url)
  const parsed = new URL(url, 'http://placeholder')
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) parsed.searchParams.delete(key)
    else parsed.searchParams.set(key, String(value))
  }
  return absolute ? parsed.href : `${parsed.pathname}${parsed.search}${parsed.hash}`
}

/** The path of a URL with its query and hash removed. */
export function pathOf(url: string | URL): string {
  return typeof url === 'string' ? new URL(url, 'http://placeholder').pathname : url.pathname
}

const SECRET_PARAMS: ReadonlySet<string> = new Set([
  'access_token',
  'api_key',
  'apikey',
  'auth',
  'code',
  'key',
  'password',
  'secret',
  'signature',
  'sig',
  'token',
])

/**
 * A URL safe for a log line or an error meta: the userinfo, and the value of any parameter whose name looks like a
 * secret, are replaced with `[redacted]`. Everything else is kept, so the line still names the target.
 */
export function redactUrl(url: string | URL): string {
  const absolute = typeof url === 'string' ? /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url) : true
  let parsed: URL
  try {
    parsed = typeof url === 'string' ? new URL(url, 'http://placeholder') : new URL(url.href)
  } catch {
    return '[invalid url]'
  }
  if (parsed.username !== '' || parsed.password !== '') {
    parsed.username = 'redacted'
    parsed.password = ''
  }
  for (const name of Array.from(parsed.searchParams.keys())) {
    if (SECRET_PARAMS.has(name.toLowerCase())) parsed.searchParams.set(name, '[redacted]')
  }
  const result = absolute ? parsed.href : `${parsed.pathname}${parsed.search}${parsed.hash}`
  return result.replace('redacted:redacted@', 'redacted@').replace('redacted:@', 'redacted@')
}

/** Normalises a base URL to have no trailing slash: `'https://api.example.com/v1/'` → `'https://api.example.com/v1'`. */
export function trimTrailingSlash(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === '/') end--
  return url.slice(0, end)
}

/** Whether two URLs share an origin: scheme, host and port. A relative path is compared against the base it resolves on. */
export function isSameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left, 'http://placeholder').origin === new URL(right, 'http://placeholder').origin
  } catch {
    return false
  }
}
