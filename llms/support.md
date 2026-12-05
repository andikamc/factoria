# @factoria-js/support

- **Version**: `1.1.0`
- **Directory**: `packages/support`
- **Description**: Factoria support: the shared, dependency-free helper toolkit (fs, crypto, process, net, stream, JSON, async, data, string, URL, semver), plus HTML escaping, type guards, cookie reading, media type, snake case, route prefixes and abort reasons

## README

# @factoria-js/support

Shared helpers that the framework packages use, so a package does not define its own copy of a hash, a cookie
parser or a path check. The package has no dependencies and imports no Node built-in from its root, which is what
lets the same helpers run on any runtime.

The subpaths are `./async`, `./crypto`, `./data`, `./fs`, `./json`, `./net`, `./process`, `./semver`, `./stream`,
`./string` and `./url`. Import the narrow one you need; the root carries only the helpers that touch nothing.

```ts
import { escapeHtml, isPlainObject, mediaType, readCookie, snakeCase } from '@factoria-js/support'

const safe = escapeHtml('<b>"hi"</b>')
const plain = isPlainObject({ a: 1 })
const session = readCookie('theme=dark; sid=abc', 'sid')
const type = mediaType(new Headers({ 'content-type': 'Application/JSON; charset=utf-8' }))
const column = snakeCase('HTTPServer')
void safe
void plain
void session
void type
void column
```

`escapeHtml` escapes `& < > " '`` ` `` and turns `null` and `undefined` into an empty string. `escapeXml` is the same
for XML, using `&apos;` where `escapeHtml` uses `&#39;`. `escapeLike` escapes `%` and `_` for a `LIKE` pattern.

`snakeCase` puts `_` before every upper-case letter except the first, so an acronym is split letter by letter:
`HTTPServer` becomes `h_t_t_p_server`.

## net

`isNonPublicAddress` is the SSRF check: it refuses loopback, private, link-local, CGNAT, multicast, reserved and
every IPv6 form that embeds one of them, including `::ffff:0:a.b.c.d` and the local-use NAT64 prefix.

```ts
import { createAddressMatcher, hostName, matchHost } from '@factoria-js/support/net'

const host = hostName('Api.Example.com:8443')
const allowed = matchHost(host, ['.example.com'])
const trusted = createAddressMatcher(['10.0.0.0/8', 'fd00::/8'])
const isTrusted = trusted('10.1.2.3')
void allowed
void isTrusted
```

## fs

`writeFileAtomic` writes beside the target and renames, so a reader never sees a half-written file, and a `0600`
`.env` keeps its mode. `resolveInside` refuses a path that leaves its root through `..`, an absolute path, a NUL
byte or a symlink.

```ts
import { ensureDir, readJsonFile, walk, writeFileAtomic, writeJsonFile } from '@factoria-js/support/fs'

await ensureDir('tmp-example')
await writeJsonFile('tmp-example/settings.json', { theme: 'dark' })
const settings = await readJsonFile<{ theme: string }>('tmp-example/settings.json')
await writeFileAtomic('tmp-example/notes.txt', 'line one\n', { ensureDir: true, mode: 0o600 })
for await (const entry of walk('tmp-example', { exts: ['.json'] })) void entry
void settings
```

## async, crypto, data, json, semver

```ts
import { createLimiter, retry, sleep, withTimeout } from '@factoria-js/support/async'

const limit = createLimiter(4)
const one = await limit.run(() => Promise.resolve('a'))
const again = await retry(() => Promise.resolve('b'), { retries: 3, minDelayMs: 5 })
const quick = await withTimeout(Promise.resolve('c'), 2_000)
await sleep(5)
void one
void again
void quick
```

```ts
import { hash, hmac, randomToken, safeEqual } from '@factoria-js/support/crypto'

const digest = hash('sha256', 'hello')
const signature = hmac('sha256', 'secret', 'payload')
const token = randomToken(32)
const same = safeEqual(signature, hmac('sha256', 'secret', 'payload'))
void digest
void token
void same
```

```ts
import { createLru, deepMerge, parseBytes, parseDuration, slugify, stableStringify } from '@factoria-js/support/data'

const cache = createLru({ max: 500, ttlMs: 60_000 })
cache.set('u1', { name: 'Ada' })
const settings = deepMerge({ theme: 'light' }, { theme: 'dark' })
const slug = slugify('Café Ñandú')
const ttl = parseDuration('2h 30min')
const limit = parseBytes('1.5 MB')
const key = stableStringify({ b: 1, a: 2 })
void settings
void slug
void ttl
void limit
void key
```

```ts
import { safeJsonParse, safeJsonParseOr } from '@factoria-js/support/json'

const body = safeJsonParse('{"name":"Ada","__proto__":{"admin":true}}', { maxDepth: 8 })
const fallback = safeJsonParseOr('{not json', { name: '' })
void body
void fallback
```

```ts
import { compareVersions, satisfies } from '@factoria-js/support/semver'

const order = compareVersions('1.2.3', '1.10.0')
const fits = satisfies('1.2.9', '^1.2.3')
void order
void fits
```

## Public entry point

`packages/support/src/index.ts`

```ts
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
```
