# @factoria-js/support

- **Version**: `1.3.0`
- **Directory**: `packages/support`
- **Description**: Factoria support: the shared, dependency-free helper toolkit (fs, crypto, process, net, stream, JSON, async, data, string, URL, semver), plus HTML escaping, type guards, cookie reading, media type, snake case, route prefixes and abort reasons

## README

# @factoria-js/support

Small helpers that the framework packages share. The package has no dependencies: import the helpers from `@factoria-js/support` and do not define your own copies.

- `escapeHtml(value)` escapes `& < > " ' \`` for HTML. `null` and `undefined` become an empty string; any other value is converted with `String()` first.
- `isRecord(value)` is `true` for any non-null object that is not an array. Dates, Maps and class instances count as records.
- `isPlainObject(value)` is `true` only for objects whose prototype is `Object.prototype` or `null`. Class instances, arrays and Dates are not plain.
- `readCookie(header, name)` returns the value of one cookie from a `Cookie` header, or `undefined` when the header is `null` or the cookie is absent. The first cookie with that name wins. Names and values are trimmed, and the value is returned as sent: it is **not** percent-decoded, so token comparisons see the same bytes the client sent.
- `mediaType(headers)` returns the `content-type` without parameters, trimmed and lowercased, or `''` when the header is missing.
- `snakeCase(name)` puts `_` before every upper-case letter except the first, then lowercases: `userId` becomes `user_id`. Acronyms are split letter by letter: `HTTPServer` becomes `h_t_t_p_server`.
- `normalizeRoutePrefix(path)` removes trailing slashes and makes sure the prefix starts with one: `''` becomes `/`, `admin/` becomes `/admin`.
- `abortReason(signal)` returns the signal's reason when it is an `Error`. Otherwise it returns an `AbortError` `DOMException`.
- `escapeXml(value)` escapes `& < > " '` for XML and SVG, using `&apos;` where `escapeHtml` uses `&#39;`.
- `parseMediaType(value)` is `mediaType` for a plain string (or `null`/`undefined`): the type and subtype without parameters, trimmed and lowercased, or `''`.
- `escapeLike(value, escapeChar = '!')` escapes `%` and `_` so a `LIKE` pattern matches them literally. Pass `\` where that is the database default (PostgreSQL, MySQL). The escape character itself is escaped too; a `RangeError` is thrown for an escape character that is not one character, or is `%` or `_`.

## Use it

```ts
import { escapeHtml, isPlainObject, mediaType, readCookie } from '@factoria-js/support'

const safe = escapeHtml('<b>"hi"</b>')
const plain = isPlainObject({ a: 1 })
const session = readCookie('theme=dark; sid=abc', 'sid')
const type = mediaType(new Headers({ 'content-type': 'Application/JSON; charset=utf-8' }))
void safe
void plain
void session
void type
```

## async (`@factoria-js/support/async`)

Promise helpers: limits, retries, timeouts, deduplication, debouncing and waiting. Timers are cleared on every path.

- `createLimiter(concurrency)` returns a `Limiter` whose `run(task)` runs at most `concurrency` tasks at once. A task that throws still releases its slot; `clear()` rejects the queued tasks with code `ECLEARED`. Throws `RangeError` for a non-positive `concurrency`.
- `sleep(ms, { signal })` waits `ms` milliseconds and rejects with `signal.reason` on abort. Unlike core's `sleep`, it rejects, so an abort can be told apart from a finished wait. Throws `RangeError` above 2147483647 ms (the `setTimeout` limit).
- `retry(fn, options)` runs `fn` until it succeeds or the retries are spent, then rejects with the last error. Options: `retries`, `minDelayMs`, `maxDelayMs`, `factor`, `jitter`, `shouldRetry`, `retryAfterMs`, `onRetry`, `signal`.
- `withTimeout(work, ms, { signal, error })` rejects if `work` does not settle in time. A function `work` receives an `AbortSignal` that aborts on timeout. A late result is ignored.
- `singleFlight()` returns a deduplicator: calls with the same key while one is in flight share its promise. Its `size` is the number of flights in progress.
- `debounce(fn, waitMs, options)` and `throttle(fn, intervalMs, options)` return functions with `cancel()`, `flush()` and `pending()`. Options: `leading`, `trailing`, and for debounce `maxWaitMs`. Throws `RangeError` for an invalid wait.
- `createKeyedMutex()` returns `run(key, task)` and `isLocked(key)`. Tasks with the same key run one at a time in arrival order; different keys run in parallel.
- `memoizeAsync(fn, options)` caches resolved results per key, with `max`, `ttlMs`, `key` and `cacheRejections`. Returns a function with `clear()` and `delete(...)`.
- `waitFor(check, { intervalMs, timeoutMs, signal })` polls until `check` returns a truthy value, and rejects on timeout or abort.
- `once(promise)` resolves to `{ ok, value }` or `{ ok: false, error }` and never rejects.

```ts
import { createLimiter, retry, sleep, withTimeout } from '@factoria-js/support/async'

const limit = createLimiter(4)
const pages = await Promise.all(['a', 'b', 'c'].map((id) => limit.run(() => fetch(`/api/${id}`).then((r) => r.text()))))
const body = await retry(() => fetch('/api/status').then((r) => r.text()), { retries: 3, minDelayMs: 100 })
const quick = await withTimeout((signal) => fetch('/api/slow', { signal }).then((r) => r.text()), 2_000)
await sleep(50)
void pages
void body
void quick
```

## crypto (`@factoria-js/support/crypto`)

Hashing, HMAC, random values and constant-time comparison, on `node:crypto` only.

- `hash(algorithm, data, encoding?)` and `sha256(data, encoding?)` hash a string (UTF-8) or bytes. The default encoding is `hex`; `'buffer'` returns a `Buffer`. `sha1` and `md5` are for interop checksums only, never for security.
- `hmac(algorithm, key, data, encoding?)` computes an HMAC. `sha1` is for interop (for example TOTP) only.
- `hashStream(source, algorithm?, encoding?)` hashes an async iterable, a Node `Readable` or a web `ReadableStream` without buffering it.
- `randomToken(bytes = 32, encoding = 'base64url')` returns a random token of 1 to 1024 bytes, as `base64url` or `hex`.
- `randomString(length, alphabet?)` returns a random string drawn without bias from the alphabet (default 64 URL-safe characters). The alphabet needs 2 to 256 distinct characters.
- `uuidv7()` returns a UUIDv7 that is monotonic within the process: ids sort in creation order as strings, even within one millisecond. Node's `randomUUIDv7()` is not monotonic: on Node 26.14, about half of same-millisecond pairs come out of order.
- `safeEqual(a, b)` compares two values in constant time. Both inputs are hashed to fixed-size digests before the comparison, so timing does not depend on their lengths.

```ts
import { hash, hashStream, hmac, randomString, randomToken, safeEqual, uuidv7 } from '@factoria-js/support/crypto'

const digest = hash('sha256', 'hello')
const signature = hmac('sha256', 'secret', 'payload')
const fileHash = await hashStream(new Blob(['hello']).stream())
const token = randomToken(32)
const code = randomString(8, '0123456789')
const id = uuidv7()
const ok = safeEqual(signature, hmac('sha256', 'secret', 'payload'))
void digest
void fileHash
void token
void code
void id
void ok
```

## data (`@factoria-js/support/data`)

Bounded caches, object helpers, slugs, parsing of durations and sizes, and stable JSON.

- `createLru({ max, ttlMs, now, onEvict })` returns a bounded `LruCache` with `get`, `peek`, `set(key, value, { ttlMs })`, `has`, `delete`, `clear`, `prune`, `keys`, `values`, `entries` and `size`. Least-recently-used entries are evicted first.
- `pick(source, keys)` and `omit(source, keys)` return a new object with the listed keys included or left out. The source is not changed.
- `deepMerge(target, ...sources)` merges plain objects recursively. The keys `__proto__`, `constructor` and `prototype` are skipped at every depth, and an `undefined` value never overwrites an existing one.
- `slugify(text, { separator, maxLength, keepMarks })` turns text into a URL slug. Accents are removed; non-Latin scripts are kept unless `keepMarks: 'none'`.
- `parseDuration(input)` reads a duration (`'2h 30min'`, or a number of milliseconds) and returns milliseconds. A bare number in a string is refused. Throws `TypeError` for an input that is not a duration.
- `parseBytes(input)` reads a size (`'1.5 MB'`, or a number of bytes) and returns bytes. Throws `TypeError` for an input that is not a size.
- `clamp(value, min, max)` returns `value` between `min` and `max`, both inclusive. Throws `RangeError` when `min` is above `max`.
- `splitList(value, { separator, lowercase })` splits a delimited list into trimmed, non-empty entries. `null` and `undefined` give `[]`.
- `stableStringify(value, { bigint })` is JSON with object keys sorted at every depth, so equal values give equal text. A cyclic structure throws `TypeError`.

```ts
import { createLru, deepMerge, parseBytes, parseDuration, slugify, stableStringify } from '@factoria-js/support/data'

const cache = createLru<string, { name: string }>({ max: 500, ttlMs: 60_000 })
cache.set('u1', { name: 'Ada' })
const settings = deepMerge({ theme: 'light' }, JSON.parse('{"theme":"dark"}'))
const slug = slugify('Café Ñandú')
const ttl = parseDuration('2h 30min')
const limit = parseBytes('1.5 MB')
const key = stableStringify({ b: 1, a: 2 })
void cache
void settings
void slug
void ttl
void limit
void key
```

## json (`@factoria-js/support/json`)

Prototype-safe JSON parsing for untrusted input.

- `safeJsonParse(text, { maxDepth })` is `JSON.parse` that drops `__proto__`, `constructor` and `prototype` keys at every depth and returns null-prototype objects. A `SyntaxError` passes through. Input nested deeper than `maxDepth` throws an error with code `EDEPTH`.
- `safeJsonParseOr(text, fallback, options)` returns `fallback` for malformed text. Only `SyntaxError` is caught.

```ts
import { safeJsonParse, safeJsonParseOr } from '@factoria-js/support/json'

const body = safeJsonParse<{ name: string }>('{"name":"Ada","__proto__":{"admin":true}}', { maxDepth: 8 })
const fallback = safeJsonParseOr('{not json', { name: '' })
void body
void fallback
```

## net (`@factoria-js/support/net`)

Host names, IP addresses and address lists, on `node:net` only.

- `hostName(raw)` returns the lowercase host of a `Host` value or configured entry, without port, brackets or a trailing dot. Returns `''` for an invalid value. Userinfo and paths are refused, not parsed.
- `matchHost(name, entries)` is `true` when `name` (a `hostName` result) is in `entries`. A leading `.` matches the domain and its subdomains; other entries match exactly.
- `isLoopbackHost(name)` is `true` for `localhost`, `*.localhost`, `::1`, 127.0.0.0/8 and IPv4-mapped loopback.
- `isNonPublicAddress(address)` is the SSRF check: `true` when a connection to this literal address must be refused. Refuses private, loopback, link-local, CGNAT, multicast and reserved space, Teredo, and zone-scoped addresses.
- `parseCidr(entry)` parses `10.0.0.0/8`, `fd00::/8` or an exact address. Refuses an out-of-range prefix, zone ids, and an IPv4-mapped IPv6 network with a prefix below 96.
- `createAddressMatcher(entries)` returns a function that tests an address against the entries. An IPv4-mapped IPv6 address matches IPv4 rules.
- `expandIpv6(address)` returns the eight 16-bit groups of an IPv6 address, or `undefined`.

```ts
import { createAddressMatcher, hostName, isNonPublicAddress, matchHost } from '@factoria-js/support/net'

const host = hostName('Api.Example.com:8443')
const allowed = matchHost(host, ['.example.com'])
const trusted = createAddressMatcher(['10.0.0.0/8', 'fd00::/8'])
const blocked = isNonPublicAddress('169.254.169.254')
void allowed
void trusted('10.1.2.3')
void blocked
```

## process (`@factoria-js/support/process`)

Runs a program with no shell, with timeouts, output limits and a process-tree kill.

- `runProcess(file, args, options)` runs `file` with `args` and resolves with `code`, `signal`, `stdout`, `stderr`, `timedOut`, `truncated` and `durationMs`. A timeout or truncation is reported in the result, not thrown. It rejects only when the process cannot be spawned, when `onSpawn` throws, or when `signal` aborts.
- Options: `cwd`, `env`, `input`, `stdout` and `stderr` (`'capture'`, `'ignore'` or `'inherit'`), `encoding`, `maxOutputBytes` (default 1 MiB), `timeoutMs`, `killGraceMs` (default 1000), `signal`, `killTree` (default `true`), `extraPipes` and `onSpawn`.
- `runProcess` never uses a shell. Passing `shell` is rejected with a `TypeError`. On timeout, abort or truncation the whole process tree is stopped: SIGTERM, then SIGKILL after the grace period.
- `stopProcessTree(child, { killGraceMs })` stops a long-lived child that `runProcess` does not own.

```ts
import { runProcess } from '@factoria-js/support/process'

const result = await runProcess('git', ['status', '--short'], { timeoutMs: 10_000, maxOutputBytes: 64 * 1024 })
if (result.timedOut || result.code !== 0) throw new Error('git status failed')
void result.stdout
```

## semver (`@factoria-js/support/semver`)

Strict SemVer 2.0.0 parsing and precedence comparison.

- `parseSemver(text, { loose })` returns `{ major, minor, patch, prerelease, build }`, or `undefined` for text that is not a version. Strict by default; `loose: true` also accepts a leading `v` or `=` and surrounding whitespace.
- `compareSemver(a, b)` returns `-1`, `0` or `1` by precedence. Build metadata is ignored. Throws `TypeError` naming the input that is not a version.
- `majorOf(text)` returns the major number, read loosely, or `undefined`.

```ts
import { compareSemver, majorOf, parseSemver } from '@factoria-js/support/semver'

const version = parseSemver('1.2.3-beta.1+build.5')
const order = compareSemver('1.0.0', '1.0.0-rc.1')
const major = majorOf('v3.1.0')
void version
void order
void major
```

## stream (`@factoria-js/support/stream`)

Byte-capped reads. Every helper counts real bytes, so a lying `Content-Length` or a chunked body is held to the same cap.

- `readBytes(source, { maxBytes, signal, error })` collects a web stream, async iterable or Node `Readable` into a `Uint8Array`. It refuses as soon as the total exceeds `maxBytes` and rejects with `signal.reason` on abort. The source is cancelled either way.
- `readText(source, options)` does the same and decodes UTF-8 with a fatal decoder. Invalid UTF-8 throws code `EUTF8`.
- `limitBytes(source, maxBytes, options)` passes chunks through and errors the returned stream once the total exceeds `maxBytes`.
- `assertContentLength(headers, maxBytes, options)` checks a declared `Content-Length` before any byte is read. A malformed value throws `EHEADER`; an over-cap value throws `ELIMIT`.

```ts
import { assertContentLength, readText } from '@factoria-js/support/stream'

async function readUpload(request: Request): Promise<string> {
  assertContentLength(request.headers, 1024 * 1024)
  if (request.body === null) return ''
  return readText(request.body, { maxBytes: 1024 * 1024 })
}
void readUpload
```

## string (`@factoria-js/support/string`)

Case conversion, text shaping, interpolation and filename safety.

- `words(text)` splits text into words, keeping acronyms together (`XMLHttpRequest` gives `XML`, `Http`, `Request`).
- `camelCase`, `pascalCase`, `kebabCase`, `constantCase`, `titleCase`, `upperFirst`, `lowerFirst`: built on `words`.
- `truncate(text, maxLength, { omission, wordBoundary })` shortens text to grapheme clusters, the omission included. An emoji or flag is never split.
- `mask(text, { start, end, char })` hides all but the first `start` and last `end` graphemes, for emails and card numbers in logs. A short value is never shown in full.
- `interpolate(template, values, { onMissing })` fills `{name}` and `{a.b}`. Only own properties are read, so `{constructor}` and `{__proto__}` count as missing. Missing values throw unless `onMissing` is set.
- `dedent(text)` or the tag `` dedent`...` `` removes the indentation shared by every non-blank line.
- `sanitizeFilename(name, { replacement, maxBytes })` makes a name safe for a file system. Unsafe characters (`/ \ : * ? " < > |` and control characters) become `replacement`, and leading or trailing dots and spaces are removed, so `.` and `..` become `replacement`. Reserved Windows names (`CON`, `NUL`, `COM1`…`COM9`, `LPT1`…`LPT9`, including the superscript forms `COM¹`…`LPT³`) get `replacement` in front. Names longer than `maxBytes` UTF-8 bytes are cut, keeping the extension. Throws `TypeError` when the result would be empty or only dots and spaces, which can happen only with such a `replacement`.
- `formatRelativeTime(date, { locale, numeric, now })` describes a date relative to now, for example `3 days ago`.

```ts
import { camelCase, dedent, interpolate, mask, sanitizeFilename, truncate } from '@factoria-js/support/string'

const key = camelCase('user_id')
const preview = truncate('A long article title', 12)
const card = mask('4111111111111111', { start: 0, end: 4 })
const greeting = interpolate('Hello {name}', { name: 'Ada' })
const file = sanitizeFilename('../../etc/passwd')
const sql = dedent`
  select *
  from users
`
void key
void preview
void card
void greeting
void file
void sql
```

## url (`@factoria-js/support/url`)

URL joining, query merging and the open-redirect check, on the WHATWG `URL`.

- `joinUrl(base, ...segments)` joins path segments with one `/` between parts. A segment that would leave the base throws `TypeError`: one with `..`, a dot segment, a scheme, a leading `//`, a backslash or a control character.
- `withQuery(url, params)` sets query parameters and keeps the hash. `null` gives an empty value, `undefined` skips the key, and an array repeats it.
- `withTrailingSlash(url)` and `withoutTrailingSlash(url)` add or remove the trailing `/`.
- `isAbsoluteUrl(value)` and `isRelativeUrl(value)` test the form of a URL. `isRelativeUrl` is `false` for protocol-relative `//host`.
- `isSafeRedirect(target, { allowedHosts, allowedOrigins })` is `true` only for a path that starts with one `/` (not `//` or `/\`), or an absolute `http(s)` URL whose origin or host is allowed. Refused: the empty string, whitespace, control characters, backslashes, every other scheme (`javascript:`, `data:`, `file:`), and userinfo such as `https://allowed.com@evil.com`.
- `safeRedirect(target, fallback, options)` returns `target` when it is safe, otherwise `fallback`. A fallback that is itself unsafe throws `TypeError` at the call.

```ts
import { isSafeRedirect, joinUrl, safeRedirect, withQuery } from '@factoria-js/support/url'

const endpoint = joinUrl('https://api.example.com/v1', 'users', '42')
const search = withQuery('/search', { q: 'cats', page: 2 })
const next = safeRedirect(new URLSearchParams('next=/inbox').get('next') ?? '/', '/')
const external = isSafeRedirect('https://app.example.com/home', { allowedHosts: ['.example.com'] })
void endpoint
void search
void next
void external
```

## fs (`@factoria-js/support/fs`)

`@factoria-js/support/fs` is `node:fs` plus extra-fs style helpers. Every export of `node:fs` is re-exported unchanged, so `import fs from '@factoria-js/support/fs'` and every named import work as they do with `node:fs`. Swapping the specifier is the whole migration. `@factoria-js/support/fs/promises` does the same for `node:fs/promises`.

Naming rule: async helpers take the bare name, and their synchronous twin ends in `Sync`. No addition reuses a `node:fs` name. That is why the existence check is `pathExists`, not `exists`: `node:fs` still exports the callback-style `exists`.

- `pathExists(path, options?)` / `pathExistsSync` is `true` when the path exists and meets the options: `isFile`, `isDirectory`, `isReadable`. A dangling symlink or an error while checking gives `false`.
- `ensureDir(path)` / `ensureDirSync` creates the directory and its parents. It does nothing when the directory exists.
- `ensureFile(path)` / `ensureFileSync` creates an empty file and its parents. An existing file keeps its content.
- `ensureSymlink(target, path)` and `ensureLink(existing, path)`, with `Sync` twins, create a symbolic or hard link with missing parents. An existing entry at `path` is kept.
- `emptyDir(dir)` / `emptyDirSync` creates the directory if it is missing, otherwise deletes everything inside it.
- `copy(src, dest, options?)` / `copySync` copies a file or tree recursively. Options: `overwrite` (default `false`, an existing destination is an `EEXIST` error) and `preserveTimestamps` (default `false`). Copying a path into itself is an error.
- `move(src, dest, options?)` / `moveSync` renames, falling back to copy then remove across devices. `overwrite` defaults to `false`. Moving a path into itself is an error.
- `remove(path)` / `removeSync` deletes a file or tree. A missing path is not an error.
- `walk(root, options?)` / `walkSync` yields `{ path, name, isFile, isDirectory, isSymlink }` depth first. Options: `maxDepth` (`1` means direct children), `includeFiles`, `includeDirs`, `followSymlinks` (cycles are detected), `exts` (for example `['.ts']`), `match` and `skip` (arrays of `RegExp`).
- `expandGlob(pattern, options?)` / `expandGlobSync` yields the same entries for a glob pattern, using Node's `glob`. Options: `cwd` and `exclude`.
- `readTextFile(path)` / `readTextFileSync` reads UTF-8 and turns `\r\n` and `\r` into `\n`.
- `writeTextFile(path, text, options?)` / `writeTextFileSync` writes UTF-8 with line endings set to `options.eol` (`'\n'` or `'\r\n'`). The default is the operating system's `EOL`.
- `readJsonFile(path)` / `readJsonFileSync` parses JSON. A syntax error throws an `Error` whose message names the file.
- `writeJsonFile(path, data, options?)` / `writeJsonFileSync` writes JSON with `spaces` indentation (default 2) and a trailing newline. `ensureDir: true` creates the parent first.
- `unwrapDir(dir)` / `unwrapDirSync` moves the contents of a directory up while it holds exactly one directory, and returns the first directory it unwrapped, or `undefined`.
- `writeFileAtomic(path, data, options?)` / `writeFileAtomicSync` writes to a temporary file beside the target, then renames it over the target. A failed write removes the temporary file. The new file keeps the mode of the file it replaces (a `0600` `.env` stays `0600`), and keeps the owner when running as root. Options: `ensureDir` (create the parent first), `mode` (permission bits, applied even for a new file, overriding the umask), and `fsync` (default `false`). With `fsync: true` the data is flushed before the rename and the parent directory after it, which is what makes the write survive a power loss; without it, a crash soon after the write can leave the new name pointing at empty or missing data.
- `writeStreamAtomic(path, source, options?)` writes an async iterable, a Node `Readable` or a web `ReadableStream` the same way and resolves with `{ bytes }`. Options: `ensureDir`, `mode`, `fsync`, and `signal`. An abort or a failing source removes the temporary file, leaves the target untouched and rejects with the signal's reason.
- `resolveInside(root, path, options?)` / `resolveInsideSync` returns the absolute path of `path` under `root`, or throws an error with `code: 'EOUTSIDE'` when it leaves `root`: through `..`, an absolute path, a NUL byte, or a symlink whose real location is outside `root`. Option `mustExist` makes a missing target an `ENOENT` error. A root that does not exist yet gets the lexical check only.
- `withFileLock(path, work, options?)` runs `work` while holding a lock file, created with `wx` and holding `{ pid, hostname, acquiredAt }`. The lock is always removed afterwards. A held lock fails with `code: 'ELOCKED'` after `retries` attempts (default `0`, with `retryDelayMs` default `50`, jittered). Option `staleMs` takes over a lock that has not been refreshed for that long, and the holder refreshes its lock every `staleMs / 2` while it works. Option `signal` stops the wait. The lock is advisory: a process that does not ask for it is not stopped.
- `makeTempDir(prefix, options?)` / `makeTempDirSync` creates a temporary directory and returns `{ path }`, which is removed recursively by `await using` (or `using` for the sync variant). Options: `dir` (default `os.tmpdir()`) and `mode` (default `0o700`).
- `withTempDir(prefix, work, options?)` / `withTempDirSync` runs `work` with a new temporary directory and removes it afterwards, also when `work` throws. Options are the same as `makeTempDir`.

Inspired by [@nodef/extra-fs](https://jsr.io/@nodef/extra-fs) and [@std/fs](https://jsr.io/@std/fs) (MIT).

```ts
import { ensureDir, pathExists, readJsonFile, walk, writeJsonFile, writeTextFile } from '@factoria-js/support/fs'

const dir = 'tmp-example'
await ensureDir(dir)
await writeJsonFile(`${dir}/settings.json`, { theme: 'dark' })
const settings = await readJsonFile<{ theme: string }>(`${dir}/settings.json`)
await writeTextFile(`${dir}/notes.txt`, 'line one\r\nline two', { eol: '\n' })
const hasNotes = await pathExists(`${dir}/notes.txt`, { isFile: true })
for await (const entry of walk(dir, { exts: ['.json'] })) void entry
void settings
void hasNotes
```

```ts
import { makeTempDir, resolveInside, withFileLock, writeFileAtomic } from '@factoria-js/support/fs'

await using scratch = await makeTempDir('example-')
const target = await resolveInside(scratch.path, 'settings/app.env')
await writeFileAtomic(target, 'MODE=dark\n', { ensureDir: true, mode: 0o600 })
await withFileLock(`${scratch.path}/build.lock`, () => 'built', { staleMs: 60_000 })
```

## Public entry point

`packages/support/src/index.ts`

```ts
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
```
