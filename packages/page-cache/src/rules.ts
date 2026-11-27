/** Response headers that are stored and replayed; `PageCacheOptions.headers` adds to them. */
export const DEFAULT_KEPT_HEADERS: readonly string[] = ['content-type', 'content-language', 'content-disposition', 'etag', 'last-modified', 'cache-control', 'vary']

/** Headers that can never be kept: they identify or authenticate one caller. */
export const FORBIDDEN_KEPT_HEADERS: readonly string[] = ['set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization', 'cookie', 'content-encoding', 'content-length']

const BLOCKING_DIRECTIVES = new Set(['private', 'no-store', 'no-cache'])

function tokens(value: string | null): string[] {
  if (value === null) return []
  return value
    .split(',')
    .map((part) => (part.split('=')[0] ?? '').trim().toLowerCase())
    .filter((part) => part !== '')
}

/**
 * True when `headers` forbid storing the response: a cookie is set, `Cache-Control` says `private`,
 * `no-store` or `no-cache`, or `Vary` names a request header the cache key does not contain (or `*`).
 */
export function forbidsStoring(headers: Headers, varied: ReadonlySet<string>): boolean {
  if (headers.has('set-cookie') || headers.has('set-cookie2') || headers.getSetCookie().length > 0) return true
  if (tokens(headers.get('cache-control')).some((directive) => BLOCKING_DIRECTIVES.has(directive))) return true
  return tokens(headers.get('vary')).some((name) => name === '*' || (name !== 'accept-encoding' && !varied.has(name)))
}

/** True for a streaming content type: such a body has no end to store. */
export function isEventStream(headers: Headers): boolean {
  return (headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() === 'text/event-stream'
}
