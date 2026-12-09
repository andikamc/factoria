<!-- Copied from docs/how-to/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# How to protect a browser app

A browser app needs sessions, CSRF protection, and per-client rate limits. Session cookies are `Secure`, `HttpOnly` and `SameSite=Lax` by default.

<!-- no-test -->
```ts
// factoria.config.ts
import { defineConfig } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { database, databaseFromEnv } from '@factoria-js/database'
import { cache, defineCacheConfig, databaseStore } from '@factoria-js/cache'
import { session } from '@factoria-js/session'
import { security } from '@factoria-js/security'

export default defineConfig({
  plugins: [
    http({ trustProxy: ['10.0.0.9'] }),               // the load balancer's address, if any (also matches ::ffff:10.0.0.9); never `true` unless every hop is yours
    database({ default: 'main', connections: { main: databaseFromEnv() } }),
    cache(defineCacheConfig({ default: 'db', stores: { db: databaseStore({ database: () => app.container.make('db') }) } })),
    session({ store: 'database' }),
    security({
      csrf: { secret: process.env.CSRF_SECRET },      // set it, or form tokens break on restart
      cors: { origins: ['https://app.example.com'], credentials: true },
      rateLimit: { limit: 60, windowMs: 60_000 },
    }),
  ],
})
```

Then put the middleware on the routes that need it:

<!-- no-test -->
```ts
router.group({ use: ['session', 'csrf'] }, (web) => {
  web.get('/settings', ({ session }) => ({ theme: session.get('theme') }))
  web.post('/settings', { use: ['rateLimit'] }, ({ session, body }) => session.put('theme', body.theme))
})
```

- **CSRF.**
  - The check uses Fetch Metadata first (`Sec-Fetch-Site`), with `Origin` as the fallback, and adds `Vary: Sec-Fetch-Site, Origin` to every response.
  - A cross-site `POST` gets 403 `FCT_E091`.
  - HTML forms include `csrfToken(ctx)` as `_csrf`.
  - To roll the check out safely, start with `csrf: { mode: 'log' }`: it logs what would be rejected without rejecting anything.
- **CORS.**
  - Only listed origins get CORS headers.
  - `credentials` together with `'*'` is refused at boot.
  - Preflights are answered before routing.
  - For many client sites under one domain, `originSuffixes: ['example.com']` also allows `https://example.com` and every `https://*.example.com` origin (https only, exact origin, echoed, never `*`). `paths` limits the preflight to listed pathnames and `rejectUnlistedMethods: true` answers only preflights for a method in `methods`; details in the [`@factoria-js/security` README](https://docs.factoria.id/packages/security#browser-uploads-from-a-domain-suffix).
  - `applyOnError: true` also adds the CORS headers to error responses (400 and up) for an allowed origin. Without it, a 401 thrown by a guard reaches the browser with no `Access-Control-Allow-Origin`, so the client cannot read the error. The same `paths`, `rejectUnlistedMethods` and `originSuffixes` rules apply to those responses.
- **Rate limits.**
  - Each client gets its own bucket by `ctx.clientIp`, the socket peer. Behind a listed proxy it is the right-most `X-Forwarded-For` hop that is not a listed proxy, so a client cannot choose its bucket by sending its own header.
  - Over the limit, the response is 429 `FCT_E092` with `Retry-After`.
  - Use the database cache store so every replica shares the count.
- **Sign-in.** Call `regenerate()` on login so the session id changes. That stops session fixation. The `session` guard of `@factoria-js/auth` does it for you.
- **Inline scripts.** Put `{nonce}` in `securityHeaders.contentSecurityPolicy` (for example `script-src {nonce}`). Each response then gets a fresh nonce, which the kernel exposes as `ctx.state.cspNonce` for your views. See the [`@factoria-js/http` README](https://docs.factoria.id/packages/http#csp-nonce-and-violation-reports).
- **Forms against bots.** `turnstile({ secretKey })` from `@factoria-js/security` checks a Cloudflare Turnstile token on a route and answers 422 `FCT_E155` when the token is missing or fails.
- **Passwords.** `assertNotBreached(password)` from `@factoria-js/security` refuses a password found in a known breach, with k-anonymity, so only a hash prefix leaves the server (`FCT_E154`).
