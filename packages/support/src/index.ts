/**
 * The root of the shared helper toolkit: text escaping, type guards, cookie and media-type reading, route prefixes,
 * snake case and abort reasons. The subpaths (`./async`, `./crypto`, `./fs`, …) hold the rest; nothing here imports
 * a Node built-in, so the root is safe on any runtime that has `Headers`.
 */

/**
 * Escapes `& < > " ' \`` for HTML. `null` and `undefined` become an empty string; any other value is `String(value)`
 * first. The apostrophe is `&#39;`, which works inside attributes and text.
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('`', '&#96;')
}

/**
 * Escapes `& < > " '` for XML and SVG, so a value can sit in element text or a quoted attribute. `null` and
 * `undefined` become an empty string. Uses `&apos;` where {@link escapeHtml} uses `&#39;`.
 */
export function escapeXml(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/**
 * `true` for a non-null object that is not an array. Dates, Maps and class instances count as records: the test is
 * about shape, not about the prototype.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `true` for an object whose prototype is `Object.prototype` or `null`. Class instances, arrays and Dates are not
 * plain. This is the guard a merge or a schema walk wants, because it refuses to descend into foreign objects.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

/**
 * Reads one cookie by name from a `Cookie` request header. `undefined` when the header is `null` or the cookie is
 * absent. The first cookie with that name wins. Names and values are trimmed, and the value is returned as sent: it
 * is not percent-decoded, so callers that compare tokens see the same bytes the client sent.
 */
export function readCookie(header: string | null, name: string): string | undefined {
  if (header === null || header === '') return undefined
  for (const part of header.split(';')) {
    const equals = part.indexOf('=')
    if (equals === -1) continue
    if (part.slice(0, equals).trim() !== name) continue
    return part.slice(equals + 1).trim()
  }
  return undefined
}

/**
 * The media type in a `Content-Type`-style value: the type and subtype without parameters, trimmed and lowercased.
 * `''` when the value is absent or empty.
 */
export function parseMediaType(value: string | null | undefined): string {
  if (value === null || value === undefined) return ''
  const semicolon = value.indexOf(';')
  const base = semicolon === -1 ? value : value.slice(0, semicolon)
  return base.trim().toLowerCase()
}

/** The media type of a request or response: {@link parseMediaType} over its `content-type` header. */
export function mediaType(headers: Headers): string {
  return parseMediaType(headers.get('content-type'))
}

/**
 * Trims trailing slashes and makes sure the prefix starts with one: `''` → `/`, `admin/` → `/admin`,
 * `/admin//` → `/admin`. Every intermediate segment keeps its own slashes, so `a//b` stays `a//b`.
 */
export function normalizeRoutePrefix(path: string): string {
  let end = path.length
  while (end > 0 && path[end - 1] === '/') end--
  const trimmed = path.slice(0, end)
  if (trimmed === '') return '/'
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/**
 * Puts `_` before every upper-case letter except the first, then lowercases: `userId` → `user_id`,
 * `already_snake` → `already_snake`. Each letter of an acronym is split: `HTTPServer` → `h_t_t_p_server`.
 */
/**
 * Puts `_` before every upper-case letter except the first, then lowercases: `userId` → `user_id`,
 * `already_snake` → `already_snake`. Each letter of an acronym is split: `HTTPServer` → `h_t_t_p_server`.
 * A `-` or a space becomes the same separator, and a run of separators collapses to one.
 */
export function snakeCase(name: string): string {
  let result = ''
  for (const char of name) {
    const upper = char >= 'A' && char <= 'Z'
    if (char === '_' || char === '-' || char === ' ') {
      if (result !== '' && !result.endsWith('_')) result += '_'
      continue
    }
    if (upper && result !== '' && !result.endsWith('_')) result += '_'
    result += upper ? char.toLowerCase() : char
  }
  return result
}

/**
 * Escapes a value for a `LIKE` pattern whose escape character is `escapeChar`, so `%` and `_` match literally. The
 * escape character itself is escaped too. The default `!` suits databases without a backslash escape; pass `\` where
 * that is the default (PostgreSQL, MySQL) and the caller's `ESCAPE` clause must name the same character.
 *
 * Throws a `RangeError` when `escapeChar` is not exactly one character (SQL `ESCAPE` takes one), or is `%` or `_`.
 */
export function escapeLike(value: string, escapeChar = '!'): string {
  if (escapeChar.length !== 1) throw new RangeError(`The LIKE escape character must be exactly one character, got "${escapeChar}".`)
  if (escapeChar === '%' || escapeChar === '_') {
    throw new RangeError(`"${escapeChar}" cannot be the LIKE escape character: it is one of the characters being escaped.`)
  }
  let result = ''
  for (const char of value) {
    if (char === escapeChar || char === '%' || char === '_') result += escapeChar
    result += char
  }
  return result
}

/**
 * The error an aborted operation rejects with: the signal's reason when it is an `Error`, else an `AbortError`
 * `DOMException`. Using the reason keeps a caller's own error (a timeout, a cancelled job) instead of flattening it.
 */
export function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason as unknown
  if (reason instanceof Error) return reason
  const error = new DOMException('This operation was aborted', 'AbortError')
  if (reason !== undefined) (error as { cause?: unknown }).cause = reason
  return error
}
