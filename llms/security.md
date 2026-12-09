# @factoria-js/security

- **Version**: `1.2.0`
- **Directory**: `packages/security`
- **Description**: Factoria security: CSRF guard (Fetch Metadata + tokens), CORS, rate limiting

## README

# @factoria-js/security

CSRF protection, CORS and rate limiting as HTTP middleware. No runtime dependencies.

```ts
import { cache, defineCacheConfig, memoryStore } from '@factoria-js/cache'
import { http } from '@factoria-js/http'
import { security } from '@factoria-js/security'

export const plugins = [
  http(),
  cache(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } })),
  security({
    csrf: { api: false },
    cors: { origins: ['https://app.example.com'], credentials: true },
    rateLimit: { limit: 10, windowMs: 60_000 },
  }),
]
```

The plugin registers the named middleware `csrf`, `cors` and `rateLimit`. Use them on a route or a group:

```ts
import { get, post } from '@factoria-js/http'

export const login = post('/login', { use: ['csrf', 'rateLimit'] }, () => ({ ok: true }))
export const feed = get('/feed', { use: ['cors'] }, () => ({ items: [] }))
```

`rateLimit` needs the `@factoria-js/cache` plugin; the app fails at boot with `FCT_E020` without it.
The middleware functions `csrf()`, `cors()` and `rateLimit()` are also exported for direct use in `use: [...]`.

## CSRF

State-changing requests (anything but `GET`, `HEAD`, `OPTIONS`) are checked in this order:

1. `api: true` and a `POST` with a simple content type (`text/plain`, urlencoded, multipart) → rejected.
2. `Sec-Fetch-Site: same-origin` or `none` → allowed. `same-site` or `cross-site` → rejected unless the `Origin` is in `allowOrigins`.
3. No `Sec-Fetch-Site`: `Origin` must equal the server's own origin, or be in `trustedOrigins` / `allowOrigins`.
4. Neither header: a valid form token is required.

Rejections are `403` with `FCT_E091`. Every response carries `Vary: Sec-Fetch-Site, Origin`.
`mode: 'log'` lets rejected requests through and logs them with `logger.warn`, for a safe roll-out.

Behind a proxy that terminates TLS the server sees `http://…` while browsers send `https://…`: list the public origin in `trustedOrigins`.

### Form tokens

```ts
import { csrfToken } from '@factoria-js/security'
import { get } from '@factoria-js/http'

export const form = get('/form', { use: ['csrf'] }, (ctx) => {
  const token = csrfToken(ctx)
  return new Response(`<form method="post" action="/submit"><input type="hidden" name="_csrf" value="${token}"></form>`, {
    headers: { 'content-type': 'text/html' },
  })
})
```

`csrfToken()` sets the `__Host-fct-csrf` cookie (`Secure; HttpOnly; SameSite=Lax; Path=/`) holding a random
value and returns its HMAC. Send the token in the `x-csrf-token` header or the `_csrf` field of a urlencoded form.
Set `csrf.secret` in production; without it a random key is made per process, so tokens stop working after a restart
and across several instances.

## CORS

`origins` are matched exactly. `origins: ['*']` together with `credentials: true` throws when `security()` is created.
A preflight (`OPTIONS` with `Access-Control-Request-Method`) from an allowed origin is answered `204` before routing.
Actual responses to an allowed origin get `Access-Control-Allow-Origin`, `Vary: Origin` and, with `credentials`,
`Access-Control-Allow-Credentials`. A disallowed origin gets **no** `Access-Control-*` header.

The `cors()` middleware only sees responses that come back from the route. A guard or middleware that **throws**
(a 401 from an auth guard, a 422 from validation, a 413 from an upload limit) answers before the middleware returns, so
the browser gets an error without `Access-Control-Allow-Origin` and cannot read the status or body. Set
`applyOnError: true` to fix that: the `security()` plugin then adds the same headers to every response with status 400 and up,
through an `http:response` filter. Responses below 400 are not touched, preflights are skipped, a response that already has
`Access-Control-Allow-Origin` is left as it is, and `origins`, `originSuffixes`, `paths`, `rejectUnlistedMethods`,
`exposeHeaders` and `credentials` apply as usual.

<!-- no-test -->
```ts
security({ cors: { origins: ['https://app.example.com'], applyOnError: true } })
```

### Browser uploads from a domain suffix

To allow every `https://*.factoria.id` site on a few upload paths only, and only for `POST` preflights:

```ts
import { security } from '@factoria-js/security'

security({
  cors: {
    origins: [],
    originSuffixes: ['factoria.id'],
    methods: ['POST'],
    allowHeaders: ['authorization', 'content-type'],
    paths: ['/files', '/images'],
    rejectUnlistedMethods: true,
  },
})
```

Then add `use: ['cors']` to the upload routes. The options work like this:

- `originSuffixes` also allows an origin whose host equals a suffix or ends with `.` plus the suffix. Only `https:` origins match, and the `Origin` header must equal its `URL.origin` exactly (no path, trailing slash or credentials). Browsers send the host in lower case; an `Origin` with upper-case letters is refused, because it differs from its `URL.origin`. The suffixes themselves may be written in any case. Matched origins are echoed, never `*`, and get `Vary: Origin`. Suffixes must be bare hosts, otherwise FCT_E024 is thrown.
- `paths` limits the preflight answer to exact pathnames. It applies to the `security()` plugin's preflight. The `cors()` middleware ignores it, because it is already attached per route.
- `rejectUnlistedMethods` answers a preflight only when its `Access-Control-Request-Method` (case-insensitive) is in `methods`, or in the default list. Any other preflight gets no answer and no `Access-Control-*` header, so routing returns its normal 404 or 405.

## Rate limiting

`rateLimit: { limit, windowMs }` counts requests per key in fixed windows with the cache's atomic `increment`.
Over the limit the 429 (`FCT_E092`) is thrown through the error pipeline, so a route or group `errorFormat` renders it in your own error shape. Without an `errorFormat` the answer is the default Problem Details body. Either way it carries `Retry-After` (seconds).

- The key defaults to `ctx.clientIp`, so each client gets its own bucket. That is the socket peer, or the first `X-Forwarded-For` hop only when `http({ trustProxy })` trusts that peer, so clients cannot pick their own bucket. Pass `key: (ctx) => …` for a user id or API token, or `key: rateLimitKey.headerOrIp(['x-api-key', 'authorization'])` to key by a SHA-256 digest of the first present credential header (falling back to `ctx.clientIp ?? 'local'`) without ever storing the raw credential.
- Use a `databaseStore()` (`store: 'name'`) to share counts between processes.
- If the cache store fails, requests are let through and a warning is logged.
- `experimentalHeaders: true` adds `RateLimit` and `RateLimit-Policy`. **Experimental**: they follow an IETF draft that may change.

## Failed-attempt limiter

`rateLimit` counts every request. `attemptLimiter({ cache, name, limit, windowMs, windowMode? })` counts only **failed** attempts per key, such as an e-mail address or a user id, and blocks the key once it has failed `limit` times. `windowMode` defaults to `'fixed'` (clock-aligned windows); `'first-failure'` starts the `windowMs` window on the first failed attempt.

- `check(key)` reports the state without counting: `{ blocked, remaining, retryAfterMs }`.
- `fail(key)` counts one failed attempt and returns the state after it.
- `clear(key)` forgets the key, for example after a successful sign-in.
- `name` separates the counters of different limiters. `cache` is the store, or a function that returns it, so `() => container.make('cache').store()` resolves the cache lazily.
- Keys are hashed with SHA-256 before they reach the cache, so an e-mail address is never stored in clear.

A login handler refuses while the key is blocked, counts each wrong password, and clears the counter on success:

<!-- no-test -->
```ts
import { attemptLimiter } from '@factoria-js/security'

// `container`, `router`, `users` and `verifyPassword` are your app's own.
const logins = attemptLimiter({ cache: () => container.make('cache').store(), name: 'login', limit: 5, windowMs: 15 * 60 * 1000 })

router.post('/login', async (ctx) => {
  const { email, password } = ctx.body as { email: string; password: string }
  const blocked = await logins.check(email)
  if (blocked.blocked) return Response.json({ error: 'too-many-attempts', retryAfter: Math.ceil(blocked.retryAfterMs / 1000) }, { status: 429 })
  const user = await users.findByEmail(email) // your app's user lookup
  if (user === undefined || !(await verifyPassword(user, password))) { // your app's password check
    await logins.fail(email)
    return Response.json({ error: 'invalid-credentials' }, { status: 401 }) // one message for both cases
  }
  await logins.clear(email)
  return { ok: true }
})
```

`clear()` forgets only the current window's counter. Counters of earlier windows expire on their own, after one window.

## Typed confirmation

`assertTypedConfirmation(actual, expected, field?, options?)` makes a destructive action wait until the user types an exact phrase, as the console does for commands. Call it in the handler, after the body is parsed. Middleware runs before the body is read, so this cannot be a middleware. A missing, non-string or different value throws `FCT_E042` (422) with the pointer `#/confirmation` (or `#/<field>`), using `options.message` when provided. The comparison is constant-time, and the phrase never appears in the error. An empty `expected` throws `FCT_E024` instead of accepting anything.

<!-- no-test -->
```ts
import { assertTypedConfirmation } from '@factoria-js/security'

// `router` and `tenants` are your app's own.
router.post('/tenants/:id/delete', (ctx) => {
  assertTypedConfirmation((ctx.body as { confirmation?: unknown }).confirmation, `delete tenant ${ctx.params.id}`)
  return tenants.delete(ctx.params.id)
})
```

## Breached passwords

`isPasswordBreached(password, options?)` checks the HaveIBeenPwned range API with k-anonymity (OWASP AFCT 5.0, NIST SP 800-63B).
Only the first five hex characters of the SHA-1 leave the process, with `Add-Padding: true`; the suffix is compared locally.
The password and the full hash are never sent or logged.

<!-- no-test -->
```ts
import { assertNotBreached } from '@factoria-js/security'

// Call it in the handler that sets a password, after your own validation rules.
// `router` and `users` are your app's own.
router.post('/password', async (ctx) => {
  const { password } = ctx.body as { password: string }
  await assertNotBreached(password) // throws FCT_E154 (422) when breached
  await users.setPassword(ctx.state.user, password)
  return { ok: true }
})
```

Options: `minCount` (default 1), `timeoutMs` (default 3000), `failClosed` (default `false`: a failed lookup lets the password through and logs a warning) and an injectable `fetch`.
`@factoria-js/validator` does not depend on this package, so combine the two yourself.

## Turnstile captcha

`turnstile({ secretKey, field?, action?, hostname? })` is middleware that verifies a Cloudflare Turnstile token at the siteverify endpoint.
The token comes from the body field `cf-turnstile-response` (or `field`), else from the header of the same name. A missing or failed token answers `422` with `FCT_E155` and the handler does not run.

<!-- no-test -->
```ts
import { turnstile } from '@factoria-js/security'

// `router` is your app's own. The secret comes from config, never a literal.
router.post('/contact', { use: [turnstile({ secretKey: process.env.TURNSTILE_SECRET! })] }, () => ({ ok: true }))
```

`verifyTurnstile(token, options)` does the same check as a plain function and resolves `true` or `false`. The secret and token are never logged.

## Signed tokens

`signToken(claims, { secret, ttlMs, now? })` returns a token: `base64url(JSON payload) + '.' + base64url(HMAC-SHA256(secret, payload))`. The payload holds the claims and `exp` (epoch ms). `verifyToken(token, { secret, expect?, now? })` returns the claims when the signature is valid, the token has not expired (now ≥ `exp` is expired), and every `expect` claim equals its value exactly. Otherwise it returns `undefined`. Malformed input never throws.

- The secret must be at least 32 characters, or the call throws `FCT_E031`. There is no fallback key: a missing secret is an error, never a random or fixed one.
- `ttlMs` must be a positive finite number (`RangeError` otherwise). A claim named `exp` is a `RangeError`, because `signToken` writes `exp` itself.
- The signature is compared in constant time.

<!-- no-test -->
```ts
import { signToken, verifyToken } from '@factoria-js/security'

// APP_KEY-sized secret from config; never a literal in code.
const secret = process.env.TOKEN_SECRET!
const token = signToken({ scope: 'export', user: 'ana' }, { secret, ttlMs: 15 * 60_000 })
const claims = verifyToken(token, { secret, expect: { scope: 'export' } })
```

## Public entry point

`packages/security/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/security`: CSRF guard, CORS and rate limiting
 * as HTTP middleware, plus a plugin that registers them by name.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/cache'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
/**
 * The `http:response` filter behind `cors.applyOnError`: adds the CORS headers to error responses (400 and up)
 * for an allowed origin. Returns the response unchanged for everything else.
 */
export { cors, corsErrorHeaders, corsPreflight } from './cors.ts'
export { CSRF_COOKIE, csrf, csrfToken } from './csrf.ts'
export { security } from './plugin.ts'
export { attemptLimiter } from './attempt-limiter.ts'
export { rateLimit, rateLimitKey } from './rate-limit.ts'
export { assertTypedConfirmation } from './typed-confirmation.ts'
export { signToken, verifyToken } from './tokens.ts'
export type { TokenClaims, TokenOptions, VerifyTokenOptions } from './tokens.ts'
export { assertNotBreached, isPasswordBreached } from './breach.ts'
export type { BreachedPasswordOptions } from './breach.ts'
export { turnstile, verifyTurnstile } from './turnstile.ts'
export type { TurnstileOptions, TurnstileVerifyOptions } from './turnstile.ts'
```
