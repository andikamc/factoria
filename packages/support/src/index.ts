/**
 * `@factoria-js/support`: shared helpers that packages copied from one another. Dependency-free; every package imports
 * them from here, and no package (core included) defines its own copy.
 */

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }

/** Escapes `& < > " ' \`` for HTML. `null` and `undefined` become an empty string; any other value is `String(value)` first. */
export function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  return text.replace(/[&<>"'`]/g, (char) => ESCAPES[char]!)
}

const XML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

/**
 * Escapes `& < > " '` for XML and SVG, so a value can sit in element text or a quoted attribute. `null` and `undefined`
 * become an empty string; any other value is `String(value)` first. Uses `&apos;` where {@link escapeHtml} uses `&#39;`.
 */
export function escapeXml(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  return text.replace(/[&<>"']/g, (char) => XML_ESCAPES[char]!)
}

/**
 * Escapes a value for a `LIKE` pattern whose escape character is `escapeChar`, so `%` and `_` match literally. The escape
 * character itself is escaped too. The default `!` suits databases without a backslash escape; pass `\` where that is the
 * default (PostgreSQL, MySQL) and the caller's `ESCAPE` clause must name the same character. Throws a `RangeError` when
 * `escapeChar` is not exactly one character (SQL `ESCAPE` takes one), or is `%` or `_`.
 */
export function escapeLike(value: string, escapeChar = '!'): string {
  if (Array.from(escapeChar).length !== 1 || escapeChar === '%' || escapeChar === '_') {
    throw new RangeError(`escapeLike: escapeChar must be one character other than % and _, got ${JSON.stringify(escapeChar)}`)
  }
  const special = new Set([escapeChar, '%', '_'])
  let out = ''
  for (const char of value) out += special.has(char) ? `${escapeChar}${char}` : char
  return out
}

/** `true` for a non-null object that is not an array. Dates, Maps and class instances count as records. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `true` for an object whose prototype is `Object.prototype` or `null`. Class instances, arrays and Dates are not plain. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  return prototype === Object.prototype || prototype === null
}

/**
 * Reads one cookie by name from a `Cookie` request header. `undefined` when the header is `null` or the cookie is absent.
 * The first cookie with that name wins. Names and values are trimmed, and the value is returned as sent: it is not
 * percent-decoded, so callers that compare tokens see the same bytes the client sent.
 */
export function readCookie(header: string | null, name: string): string | undefined {
  if (header === null) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

/**
 * The media type in a `Content-Type`-style value: the type and subtype without parameters, trimmed and lowercased.
 * `''` when the value is absent or empty.
 */
export function parseMediaType(value: string | null | undefined): string {
  return (value ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

/** The media type of a request or response: the `content-type` without parameters, trimmed and lowercased. `''` when absent. */
export function mediaType(headers: Headers): string {
  return parseMediaType(headers.get('content-type'))
}

/**
 * Puts `_` before every upper-case letter except the first, then lowercases: `userId` → `user_id`,
 * `already_snake` → `already_snake`. Each letter of an acronym is split: `HTTPServer` → `h_t_t_p_server`.
 */
export function snakeCase(name: string): string {
  let out = ''
  for (const char of name) {
    const lower = char.toLowerCase()
    out += char !== lower && out.length > 0 ? `_${lower}` : lower
  }
  return out
}

/** Trims trailing slashes and makes sure the prefix starts with one: `''` → `/`, `admin/` → `/admin`, `/admin//` → `/admin`. */
export function normalizeRoutePrefix(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/** The error an aborted operation rejects with: the signal's reason when it is an `Error`, else an `AbortError` `DOMException`. */
export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new DOMException('The query was aborted', 'AbortError')
}
