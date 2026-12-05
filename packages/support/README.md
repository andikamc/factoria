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
