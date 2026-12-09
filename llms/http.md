# @factoria-js/http

- **Version**: `1.3.0`
- **Directory**: `packages/http`
- **Description**: Factoria HTTP: kernel, router, controllers, middleware, Problem Details, security headers, node driver

## README

# @factoria-js/http

`@factoria-js/http` provides a typed router, HTTP kernel, Node server driver, middleware pipeline, schema validation, response conversion, and HTTP plugin. It uses the Fetch API `Request` and `Response` types internally and requires Node.js ≥ 26.14.0. The examples below are checked against the public exports and types (**tested**).

## 1. Install

Install from GitHub Packages: an app from `fct new` already has `@factoria-js:registry=https://npm.pkg.github.com/` in its `.npmrc`, and needs a GitHub token with `read:packages` in `~/.npmrc`. In this monorepo, `@factoria-js/http` is a workspace package. The license is MIT ([`LICENSE`](https://github.com/andikamc/factoria/blob/main/LICENSE)).

## 2. Quick start

Register the `http()` plugin with the app, add routes to its router, then construct and listen on the server. `createHttpServer()` defaults to the Node driver, host `0.0.0.0`, and port `3333`.

```ts
import { createApp } from '@factoria-js/core'
import { createHttpServer, get, http } from '@factoria-js/http'

const app = createApp({
  plugins: [http({ host: '127.0.0.1', port: 3333 })],
  processEnv: {},
})
await app.run()

const router = app.container.make('http.router')
router.controller({
  kind: 'controller',
  name: 'health',
  prefix: '/health',
  use: [],
  routes: { show: get('/', () => ({ status: 'ok' })) },
})

const server = await createHttpServer(app)
await server.listen()
```

A full application may instead use `defineController()` and `createRouter()` to define and mount routes before creating the HTTP kernel or starting the server.

## 3. Routing

Routes support literal segments and named parameters; route patterns do not accept regular expressions. A wildcard must be the final segment.

| Pattern syntax | Meaning | Example matched path | Handler parameter |
|---|---|---|---|
| `/users` | Literal path | `/users` | None |
| `/:id` | Required segment | `/users/42` with prefix `/users` | `params.id: string` |
| `/:id?` | Optional segment | `/users` or `/users/42` | `params.id?: string` |
| `/*` | Trailing wildcard | `/files/a/b` | `params.wildcard: string` |
| `/*name` | Named trailing wildcard | `/files/a/b` | `params.name: string` |

Invalid regex patterns raise `FCT_E045`. `get`, `post`, `put`, `patch`, and `del` create route definitions; `routes` provides the same builders as an object, with `routes.delete` for DELETE. On a router, `router.on(method, path, options?, handler)` registers a route for a dynamic `HttpMethod` with the same validation. `aliases` registers extra paths for the same handler (optionally `{ path, deprecated }` per alias), refused on collision (`FCT_E046`) and marked with `alias: true` in `router.list()`.

```ts
import { createRouter, defineController, get, post } from '@factoria-js/http'

const users = defineController('users', {
  prefix: '/users',
  routes: {
    show: get('/:id', { aliases: ['/members/:id'] }, ({ params }) => ({ id: params.id })),
    create: post('/', ({ response }) => response.created({ created: true })),
  },
})
const router = createRouter()
router.controller(users)
router.on('OPTIONS', '/users', () => ({ allow: ['GET', 'POST'] }))
```

### Query strings and page links

`withQuery(path, query)` appends a query string to a path, such as the result of `route()`. `undefined` and `null` values are skipped, arrays repeat the key once per item, booleans become `true` or `false`, and an existing `?` or a `#fragment` is kept. It returns `path` unchanged when nothing is added. `pageHref(ctx, patch)` builds a link to the current page from `ctx.url`: a patched key replaces all its values, `null` or `undefined` removes the key, and the result has no origin.

```ts
import { pageHref, withQuery } from '@factoria-js/http'
import type { HttpContext } from '@factoria-js/core'

export function pageLinks(ctx: HttpContext): { next: string; first: string } {
  const page = Number(ctx.query.page ?? 1)
  return {
    next: pageHref(ctx, { page: page + 1 }),
    first: pageHref(ctx, { page: undefined }),
  }
}

export const users = withQuery('/users', { sort: 'name', active: true, tag: ['a', 'b'] })
```

### Named URLs with `router.url()`

`router.url(name, params, options)` builds the URL of a named route. Params are percent-encoded, `query` is appended in the order given, and `absolute: true` prefixes `baseUrl`. An unknown route name, a missing param, or an absolute URL with no base raises `FCT_E167`. `route()` keeps its own `FCT_E051` error.

```ts
import { createRouter } from '@factoria-js/http'

const router = createRouter()
router.get('/users/:id', { name: 'users.show' }, () => 'user')

export const profile = router.url('users.show', { id: 7 }, { query: { tab: 'posts' } })
// → '/users/7?tab=posts'
```

Typing is a runtime check only: the names and params are not checked at compile time. A generated, fully typed builder would need the route list to be written out by a codegen step (the same data `describeRoutes` returns), which this batch does not add.

### API versioning

Set `version` on a route, or on a group (inherited by its routes, as the other group options are). Routes with the same method and path may coexist only when each one has a distinct `version`. Mixing a versioned and an unversioned route on the same method and path is a duplicate error (`FCT_E046`), and unversioned duplicates are detected as before.

```ts
import { createHttpKernel } from '@factoria-js/http'
import type { AppContext } from '@factoria-js/core'

declare const app: AppContext

// A route file that serves two versions of GET /items (`defineRoutes` is the usual way to write them).
const itemRoutes = {
  kind: 'routes' as const,
  register: (router: import('@factoria-js/http').Router) => {
    router.get('/items', { version: '1' }, () => 'v1')
    router.get('/items', { version: '2' }, () => 'v2')
  },
}

export const kernel = await createHttpKernel(app, {
  routes: [() => Promise.resolve(itemRoutes)],
  apiVersioning: { header: 'API-Version', default: '2', supported: ['1', '2'], deprecated: { '1': { deprecatedAt: '2026-06-01', sunset: '2027-01-01' } } },
})
```

The version is read from the first of: `query` (when named), the `header` (default `API-Version`), the `mediaTypeParam` of `Accept` (when named), a leading `v<digits>` path segment when `path: true` (the segment is removed before routing), then `default`. A request whose version no route serves gets `400` (`FCT_E147`). A route that names a version not in `supported`, or a `default` that no route serves, is a boot error (`FCT_E011`).

A request that names a version tries that version's routes first, then unversioned routes, so a route that does not change between versions needs no copies. Each deprecated version adds `Sunset` and `Link` headers from its entry. `Deprecation` is sent only when `deprecatedAt` is given; it accepts an ISO date or an HTTP date and is sent in the `@<unix seconds>` form of RFC 9745. When the matched route has a version, `ctx.state.apiVersion` holds it.

## 4. Controllers and route files

`defineController(name, { prefix, use, routes })` groups named route definitions. By default, route names are `<controller>.<key>`; a route `name` option overrides that. `defineRoutes(register)` creates a route file, commonly exported as a default value and loaded through `ServerConfig.routes`.

```ts
import { defineRoutes } from '@factoria-js/http'

export default defineRoutes((router) => {
  router.get('/health', () => ({ status: 'ok' }))
})
```

A router can also register inline routes or nest `group({ prefix, use, plugins, as }, callback)` scopes.

## 5. Middleware

Middleware has the shape `(ctx, next) => Response | Promise<Response>`. It may return early or call `next()` and modify the response. Execution order is global, group, controller, then route; after `next()` resolves, unwinding occurs in reverse order. A middleware can store request-local scratch data on `ctx.state`.

```ts
import type { Middleware } from '@factoria-js/http'

const requireAuth: Middleware = (ctx, next) => {
  if (!ctx.headers.has('authorization')) {
    return Promise.resolve(Response.json({ error: 'Unauthorized' }, { status: 401 }))
  }
  return next()
}
```

## 6. Validation

Set `params`, `query`, or `body` schemas in route options. Factoria validator schemas implement Standard Schema v1; other Standard Schema implementations work directly, including asynchronous validators. An adapter registered with `extend.validator()` can integrate a schema library that does not implement Standard Schema.

Validation failure returns `422` with `application/problem+json`, code `FCT_E042`, and pointers such as `#/body/email`. Param, query, and body issues are collected together. The parsed schema output is the type received by the handler.

```ts
import { schema } from '@factoria-js/validator'
import { createRouter, post } from '@factoria-js/http'

const createUser = schema.object({
  email: schema.string().email(),
  age: schema.coerceNumber().int().optional(),
})
const router = createRouter()
router.post('/users', { body: createUser }, ({ body }) => ({ email: body.email }))
```

## 7. Response schemas

Set `response` in route options to validate handler data before sending. By default the validator’s object schema strips keys not present in the schema. Invalid output returns `500` (`FCT_E050`) and does not expose the invalid data. An explicit `Response` returned by a handler is sent as-is.

```ts
import { schema } from '@factoria-js/validator'
import { createRouter, get } from '@factoria-js/http'

const publicUser = schema.object({ id: schema.number(), name: schema.string() })
const router = createRouter()
router.get('/me', { response: publicUser }, () => ({ id: 1, name: 'Ada', passwordHash: 'not sent' }))
```

## 8. Errors

Framework errors are returned as RFC 9457 Problem Details, with content type `application/problem+json`. Responses include `type`, `title`, `status`, stable `code`, and `requestId`; 422 adds an `errors` array. Unhandled 500 details are hidden unless debug mode permits them and the error is logged with its request ID.

| Case | Status and code | Example response fields |
|---|---|---|
| No matching route | `404`, `FCT_E040` | `{"type":"urn:factoria:error:FCT_E040","title":"Not Found","status":404,"code":"FCT_E040","requestId":"…"}` |
| Schema validation failed | `422`, `FCT_E042` | `{"type":"urn:factoria:error:FCT_E042","title":"Validation failed","status":422,"code":"FCT_E042","errors":[{"pointer":"#/body/email","detail":"Invalid email address"}]}` |
| Unexpected handler error | `500`, `FCT_E049` | `{"type":"urn:factoria:error:FCT_E049","title":"Internal Server Error","status":500,"code":"FCT_E049","requestId":"…"}` |

### Development error page

When `app.debug` is on (by default only in the `local` environment, which `fct serve` sets), a 5xx response to a client whose `Accept` header starts with `text/html` is an HTML page instead of Problem Details. It shows the error and its cause chain, the `FCT_E*` explanation and fix, a stack where each frame opens its own highlighted source excerpt (the template file and line come first for a template error), the request headers with secrets redacted, and runtime context. Light and dark follow the OS, and it runs no script. Every value is HTML-escaped, and the page is sent with `cache-control: no-store` and a CSP that allows only its inline styles. API clients, 4xx responses, and apps with debug off always get Problem Details.

### Reshaping error bodies

`errorFormat` in the `ServerConfig` (the `http()` options) runs for every error answer, after the 5xx is logged and before the development error page. Return a `Response` to send it as is, `ProblemDetails` to send that body as Problem Details (FCT_E041 keeps its `allow` header), or `undefined` to keep the default. A formatter that throws is logged with `errorFormat threw` and the default body is used. A deprecated route keeps its `Deprecation`, `Sunset` and `Link` headers on the formatted answer.

A thrown `FactoriaError` can declare response headers in `meta.headers`, for example `new FactoriaError('FCT_E092', 'Too many requests.', { status: 429, expose: true, meta: { headers: { 'retry-after': '7' } } })`. They are set on the error answer on both paths: the default Problem Details and a body that `errorFormat` returns. When `errorFormat` returns its own `Response`, a header that Response already sets wins. Only string values with names matching `/^[a-z0-9-]+$/i` are sent, and `content-type`, `content-length`, `set-cookie`, `transfer-encoding` and `connection` are always skipped. The maintenance 503 (`FCT_E146`) sends `Retry-After` this way when the state sets `retry`.

```ts
import { http } from '@factoria-js/http'
import type { ServerConfig } from '@factoria-js/http'

const config: ServerConfig = {
  errorFormat: (problem, error, ctx) => {
    if (ctx.url.pathname.startsWith('/api/')) return undefined
    return new Response('<h1>Something went wrong</h1>', {
      status: problem.status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
  },
}

export const plugin = http(config)
```

For the Ignition UI instead of this page, add [`@factoria-js/ignition`](https://github.com/andikamc/factoria/blob/main/packages/ignition/README.md). An `http:response` filter can replace the page with any other one; `parseStack` and `prefersHtml` (below) are exported for that.

## 9. Security defaults

| Control | Default behavior |
|---|---|
| Security headers | CSP, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and HSTS over HTTPS or trusted-proxy HTTPS. |
| Internal request headers | Strip `x-factoria-*` prefixes and always strip `x-middleware-subrequest`; configurable through `internalHeaderPrefixes`. |
| Handler timeout | 30 seconds; aborts `ctx.signal` and responds with `503` (`FCT_E044`). |
| Request body limit | 1 MiB for JSON, form and text bodies (`bodyLimit` can override). |
| Request data | Parsed params, query and body structures are prototype-less; unsafe keys are filtered. |
| Host allowlist | Off by default. With `allowedHosts`, a Host (or `:authority`) that is not listed gets `400` (`FCT_E047`) before routing; use it behind a proxy that does not validate Host, and in development to stop DNS rebinding against debug pages. |

The timeout and body limit can also be configured per route with `timeout` and `bodyLimit`.

`trustProxy` entries are exact addresses compared after normalisation: an IPv4-mapped IPv6 peer such as `::ffff:10.0.0.9` (how Node reports IPv4 clients on a dual-stack socket) matches `10.0.0.9` and the reverse, and IPv6 is compared case-insensitively. With a list, the client address is the right-most `X-Forwarded-For` hop that is not one of the listed proxies; with `true`, every hop is trusted and the left-most is used, so use `true` only when every hop in front of the app is yours.

### CSP nonce and violation reports

Put `{nonce}` in `securityHeaders.contentSecurityPolicy` and every response gets a fresh nonce: the kernel substitutes `'nonce-<value>'` into the header and exposes the value as `ctx.state.cspNonce` for your views. A policy without the placeholder is sent unchanged, and no nonce is created.

```ts
import { createHttpKernel } from '@factoria-js/http'
import type { AppContext } from '@factoria-js/core'

declare const app: AppContext
const audit = { record(report: Readonly<Record<string, unknown>>): void { void report } }

export const kernel = await createHttpKernel(app, {
  securityHeaders: { contentSecurityPolicy: "script-src {nonce}; report-to csp" },
  cspReport: { path: '/_csp-report', onReport: (report) => audit.record(report) },
})
```

`cspReport` mounts a `POST` endpoint (default `/_csp-report`) that accepts `application/csp-report` and `application/reports+json` bodies up to 16 KiB. It always answers `204`, so a browser never sees an error. Without `onReport`, each report is logged as one warn line with only the blocked URI and the violated directive. When `cspReport` is set, the policy also gets `report-to csp` and a `Reporting-Endpoints` header is sent.

### Maintenance mode

`fct down` puts the app into maintenance: every request gets `503` (`FCT_E146`) with `Retry-After` when `--retry` is given. `fct up` removes the state file and the app serves again within about a second. The state lives in `storage/framework/maintenance.json`, created on `fct down`, and can be moved with `maintenance.file`.

```sh
fct down --secret=open-sesame --allow=203.0.113.7 --retry=60 --message="Back at 14:00"
fct up
```

These pass through while down: health paths (`/health/live`, `/health/ready`), addresses in `--allow`, routes with `meta: { maintenance: 'allow' }`, and a browser that has visited `/<secret>` (it gets an `HttpOnly` cookie holding a per-process random token, never the secret). A restart clears the bypass cookies. A state file that exists but cannot be parsed keeps the app down, so a damaged file never opens it.

For signed, expiring URLs, use `signToken` from [`@factoria-js/security`](https://github.com/andikamc/factoria/blob/main/packages/security/README.md) rather than this package.

### Compression

Responses are compressed by default according to `Accept-Encoding`, preferring zstd, then brotli, then gzip; q-values and `*` are honoured. The body is streamed through the encoder, never buffered. `Content-Length` is removed, `Vary: Accept-Encoding` is added, and a strong `ETag` becomes weak. A response built from an in-memory string (`text`, `json`, `created`, and Problem Details) carries its UTF-8 `Content-Length`, so the `threshold` (default 1024 bytes) applies to it; a streamed body has no length and is always considered for compression.

A response is sent uncompressed when it is HEAD, 1xx, 204, or 304; already has `Content-Encoding`; has `Cache-Control: no-transform`; is `text/event-stream` (SSE); is already-compressed media (images other than SVG, video, audio, WOFF fonts, ZIP, gzip, zstd, 7z, RAR, PDF, or `application/octet-stream`); or has a known `Content-Length` under the threshold.

```ts
import type { ServerConfig } from '@factoria-js/http'

export const server: ServerConfig = {
  compression: { encodings: ['br', 'gzip'], threshold: 2048 }, // or `false` to turn it off
}
```

### Static files

`staticFile(root, name, options?)` serves one file under `root`. `name` is resolved against `root` and answered `404` (`FCT_E105`) when it is absolute, contains a NUL, leaves `root` through `..`, or is a missing file or a directory. Pass `missingStatus: 500` to throw `FCT_E105` with status `500` when a file or directory is missing on disk. The check also uses real paths: the file's `realpath` must be inside the `realpath` of `root`, so a symlink that points outside `root` gets the same `404`, while a symlink that stays inside `root` is served. The file is read whole into memory. `content-type` comes from the extension (unknown extensions get `application/octet-stream`) unless `contentType` is given. `cache-control` defaults to `no-cache`, and `cacheControl` sets it. `headers` adds extra response headers (`content-type` and `content-length` cannot be overridden). Any `cacheControl`, `contentType`, or `headers` name/value with CR, LF or NUL throws `FCT_E045` and is never sent.

The helper throws rather than returning a 404 `Response`, so the kernel answers it with the usual Problem Details body, like any other route error.

<!-- no-test -->
```ts
import { staticFile } from '@factoria-js/http'

router.get('/assets/*path', (ctx) =>
  staticFile('public', ctx.params.path, {
    cacheControl: 'public, max-age=3600',
    headers: { 'x-asset': 'public' },
  }),
)
```

### Polling events (SSE)

`ssePoll(ctx, read, options)` builds on `sse()`. It calls `read(lastEventId)` (passing the client's `Last-Event-ID` header so a reconnecting client can resume) every `intervalMs` (default 1000, at least 50) and sends an event whenever the value's key changes. The event name comes from `event` (default `message`), and `id` emits an SSE `id:` line when provided. Data is serialised the way `sse()` serialises it. The stream ends after the value `isDone` accepts, or when `read()` returns `undefined`. Aborting the request stops the wait at once and clears its timer.

<!-- no-test -->
```ts
import { ssePoll } from '@factoria-js/http'

router.get('/jobs/:id/events', (ctx) =>
  ssePoll(ctx, (lastEventId) => jobs.find(ctx.params.id, lastEventId), {
    isDone: (job) => job.state === 'finished',
    key: (job) => `${job.state}:${job.progress}`,
    id: (job) => job.seq,
  }),
)
```

### Tracing

Each request runs inside the `factoria:http.request` TracingChannel. The context object carries `span`, an OpenTelemetry-style description named `{method} {http.route}` (`GET /users/:id`, never the raw path), with `http.request.method`, `http.route`, `url.path`, `url.scheme` and `http.response.status_code` attributes. 5xx responses are marked `status: 'error'` with `error.type`; 4xx responses and client cancellations are not. An APM can subscribe without importing Factoria:

```ts
import { subscribe } from 'node:diagnostics_channel'

subscribe('tracing:factoria:http.request:asyncEnd', (message) => {
  const { span } = message as { span: { name: string; status: string; attributes: Record<string, unknown> } }
  console.log(span.name, span.attributes['http.response.status_code'], span.status)
})
```

## 10. Cancellation

`ctx.signal` is aborted when the client disconnects or when the request timeout expires (on timeout, `ctx.signal.reason` is a `FactoriaError` with code `FCT_E044`). Pass it to downstream work that accepts an `AbortSignal` so that work can stop with the request. The 503 is sent without waiting for the handler, but the framework cannot stop JavaScript that is already running: handlers must pass `ctx.signal` to their own I/O (fetch, database queries, timers) to stop work after a timeout.

```ts
import { createRouter, get } from '@factoria-js/http'

const router = createRouter()
router.get('/slow', async ({ signal }) => {
  const response = await fetch('https://service.example/data', { signal })
  return response.json()
})
```

## 11. Hooks

HTTP hooks are added to the core hook registry by this package. Hook listeners run sequentially. `intercept` can return a `Response` to skip routing or the handler; `filter` can replace the final response.

| Hook | Kind / purpose |
|---|---|
| `http:request` | Intercept before routing; return a `Response` to short-circuit. |
| `http:routeMatched` | Notification after a route is selected. |
| `http:beforeHandler` | Intercept before invoking the route handler. |
| `http:response` | Filter and replace the final `Response`. |
| `http:error` | Notification for request errors. |
| `http:upgrade` | Notification for WebSocket upgrade attempts. |

## 11a. Request and error logging

`requestLog()` and `serverErrorLog()` are opt-in plugins. Neither changes the response, and neither throws.

- `requestLog({ skipPaths })` writes one `Request handled` info line per request: `requestId`, `method`, `path`, `route` (the pattern, when matched), `status` and `ms`. The query string, headers and body are never logged. `skipPaths` defaults to the `@factoria-js/health` liveness and readiness paths (`/health/live`, `/health/ready`), so load-balancer probes do not flood the log.
- `serverErrorLog()` writes `Request returned a server error` (error level) for a 5xx a handler returned. It adds the `error`, `message` or `detail` string from a JSON body. Thrown errors are skipped: the kernel already logs them as `Request failed`.

```ts
import { createApp } from '@factoria-js/core'
import { http, requestLog, serverErrorLog } from '@factoria-js/http'

export const app = createApp({
  name: 'billing',
  plugins: [http(), requestLog({ skipPaths: ['/health/live', '/health/ready', '/metrics'] }), serverErrorLog()],
})
```

## 12. Route-scoped plugins

Register a plugin with `{ plugin, scope: 'routes' }`, then enable it on a router group with `plugins`. Hooks owned by the plugin run only for routes inside enabled groups. Plugins are global by default.

```ts
import { definePlugin } from '@factoria-js/core'
import { createRouter } from '@factoria-js/http'

const audit = definePlugin({ name: '@acme/audit' })
const router = createRouter()
router.group({ prefix: '/admin', plugins: [audit] }, (admin) => {
  admin.get('/overview', () => ({ ok: true }))
})
```

## 13. `route()` and route type generation

`route(name, params?)` builds a path from the router bound as `http.router` in the active container/request scope. Use `routeFrom(router, name, params?)` when holding a router outside that scope. `generateRouteTypes(router.list())` returns declarations for `.factoria/types/routes.d.ts`; the `RouteRegistry` interface can then provide compile-time route names and parameter types. `fct route:types` runs this for the routes mounted by the `http()` plugin and writes the file; include `.factoria/types/**/*.d.ts` in your `tsconfig.json`.

## 14. Driver conformance suite

`@factoria-js/http/conformance` is a `node:test` suite that every `HttpDriver` must pass. It starts a real server with the driver and sends requests over real sockets. The suite covers 29 cases in 10 areas: routing, middleware order, validation, Problem Details errors, security headers, streaming without buffering, WebSocket upgrade, timeouts, cancellation, and compression. The built-in `node` driver, `@factoria-js/fastify` and `@factoria-js/hono` pass every case **(tested)**.

```ts
import { node } from '@factoria-js/http'
import { runHttpConformance } from '@factoria-js/http/conformance'

runHttpConformance({
  driver: () => node(),
  // A driver without WebSocket support records the area as skipped, with the reason:
  // skip: { upgrade: 'driver has no upgrade support' },
})
```

Run the file with `node --test`. `conformanceCases()` returns the case list without running it. The suite needs `@factoria-js/testing` installed (an optional peer); the main `@factoria-js/http` entry never loads it.

## 15. SSE, WebSocket, deprecation and idempotency

`sse(ctx, source)` streams `text/event-stream`: the source gets the client's `Last-Event-ID` to resume, and a keep-alive `: ping` line goes out every 15 s. `websockets({ routes: [ws(path, options, handlers)] })` serves RFC 6455 WebSockets on the same port with no dependencies. An `Origin` allow-list (403) and `auth` (401) run before the handshake. Messages can be schema-validated, size- and rate-limited. Every socket gets close code 1001 on shutdown. The server passes the Autobahn TestSuite: 301 cases, 0 failed, with permessage-deflate (12.*, 13.*) excluded because it is not implemented **(tested)**.

```ts
import { createApp } from '@factoria-js/core'
import { http, sse, websockets, ws } from '@factoria-js/http'

export const app = createApp({
  name: 'live',
  plugins: [
    http(),
    websockets({
      routes: [ws('/chat', { origins: ['https://app.example.com'] }, { message: (socket, data) => socket.send(data as string) })],
    }),
  ],
})

export const events = (ctx: Parameters<typeof sse>[0]) =>
  sse(ctx, async function* ({ lastEventId }) {
    yield { id: Number(lastEventId ?? 0) + 1, event: 'tick', data: { at: Date.now() } }
  })
```

Route options cover API lifecycle and metadata:

- `deprecated: { at, sunset?, link? }` adds `Deprecation` (RFC 9745), `Sunset` (RFC 8594) and `Link: rel="deprecation"` to every response of the route, including error answers (4xx and 5xx), so clients see the notice even when the route fails.
- `idempotent: true` (**experimental**) replays the stored response for a repeated `Idempotency-Key`. It runs after the route's middleware, so auth and rate limits run on every request and a replay never bypasses them; a 4xx or 5xx that middleware returns is never stored. It returns 409 while the first request still runs, and 422 when the same key arrives with another body. A 5xx is not stored. It needs a `store`, or the `cache` binding from `@factoria-js/cache`. Pass `key: (ctx) => ...` to read the key from elsewhere (such as a form field). Pass `scope: (ctx) => ...` to namespace keys; tie it to the authenticated principal, for example `scope: (ctx) => String(ctx.state.userId)` set by an auth middleware, so two users sharing a key never see each other's response. Outside HTTP handlers, `idempotency(store).run(key, fingerprint, work)` reuses the same claim, replay, and conflict rules.
- `meta: { … }` attaches free-form data to the route. The kernel freezes a copy at boot, and middleware reads it as `ctx.route.meta`. A route without `meta` has no `ctx.route.meta`. An array or non-object is refused at boot with `FCT_E045`.

```ts
import type { Middleware } from '@factoria-js/http'
import { createRouter, get } from '@factoria-js/http'

const audit: Middleware = (ctx, next) => {
  ctx.state.audit = ctx.route?.meta?.area // "billing" for the route below
  return next()
}
const router = createRouter()
router.get('/invoices', { use: [audit], meta: { area: 'billing' } }, () => ({ invoices: [] }))
```

Groups accept `timeout`, `bodyLimit`, `deprecated`, and `errorFormat`. Every route in the group inherits them unless the route sets its own value. When groups are nested, the inner group wins over the outer one, and a route-level setting wins over both. `meta` is not inherited: set it on each route.

`validateInput(schema, value, part)` validates a value the handler read itself, such as one multipart field, with the same 422 `FCT_E042` problem as route validation. `part` is `'params'`, `'query'` or `'body'` and sets the pointer prefix of each issue (for example `#/body/title`).

```ts
import { schema } from '@factoria-js/validator'
import { createRouter, parseMultipart, post, validateInput } from '@factoria-js/http'

const title = schema.string().min(1).max(120)
const router = createRouter()
router.post('/posts', { bodyLimit: 2 * 1024 * 1024 }, async (ctx) => {
  let text: unknown
  for await (const part of parseMultipart(ctx.request, { maxFileSize: 1024 * 1024 })) {
    if (part.kind === 'field' && part.name === 'title') text = await validateInput(title, part.value, 'body')
  }
  return { title: text }
})
```

`describeRoutes(router)` returns each route with its schemas, for tools such as `@factoria-js/openapi`.

### Streaming multipart uploads

`request.formData()` holds every uploaded file in memory. `parseMultipart(ctx.request, options?)` reads `multipart/form-data` as it arrives instead, and yields the parts in order: `{ kind: 'field', name, value, type }` for fields and `{ kind: 'file', name, filename, type, stream }` for files. A file's bytes are pulled from the request only while you read its `stream`, so you can pipe it to a disk or S3 before the next part is read. Memory stays at about one network chunk plus one boundary length, whatever the file size.

```ts
import { createWriteStream } from '@factoria-js/support/fs'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { createRouter, parseMultipart } from '@factoria-js/http'

const router = createRouter()
router.post('/imports', { bodyLimit: 512 * 1024 * 1024 }, async (ctx) => {
  const saved: string[] = []
  for await (const part of parseMultipart(ctx.request, { maxFiles: 1, maxFileSize: 500 * 1024 * 1024 })) {
    if (part.kind === 'field') continue
    const target = `/tmp/${randomUUID()}.upload` // never part.filename: it comes from the client
    await pipeline(Readable.fromWeb(part.stream as NodeReadableStream<Uint8Array>), createWriteStream(target))
    saved.push(target)
  }
  return { saved }
})
```

| Option | Default | Limit on |
|---|---|---|
| `maxFileSize` | none (only `bodyLimit`) | bytes of one file |
| `maxFiles` | 10 | file parts |
| `maxFieldSize` | 1 MiB | bytes of one field value |
| `maxFields` | 1000 | field parts |
| `maxParts` | 1000 | parts of any kind |
| `maxHeaderSize` | 8 KiB | header block of one part (and the preamble) |

- Every exceeded limit except `maxFileSize`, a malformed or missing boundary (quoted or unquoted `boundary=` both work), an oversized header block, a part without `Content-Disposition`, repeated or folded part headers and a body that ends before the closing boundary are `FCT_E124` (400). A file over `maxFileSize` is `FCT_E043` (413), with `field` and `maxFileSize` in its meta. The route's `bodyLimit` still applies to the whole body (`FCT_E043`, 413), so raise it for upload routes.
- A file stream you do not read is drained (read and discarded, limits still enforced) when the loop asks for the next part; reading it afterwards errors. Breaking out of the loop cancels the rest of the body.
- `filename` is for **display only**: it is reduced to its base name, with path separators, control characters and bidirectional-override characters removed (`displayFilename()` does the same to any string). It is still client-controlled, so never use it as a path or storage key. `filename*=` (RFC 5987, UTF-8 or ISO-8859-1) takes precedence over `filename`.
- `type` is the client's claim. Sniff the first bytes before trusting it; `storeUploads()` in `@factoria-js/storage` does that for you.

## 16. Reference

Value exports from `@factoria-js/http`:

| Export | Purpose |
|---|---|
| `createHttpKernel` | Create a fetch-capable HTTP kernel for an app. |
| `resolveServerConfig` | Apply and validate server configuration defaults. |
| `createRouter` | Create a router for routes and controllers. |
| `defineController` | Define a named route controller. |
| `defineRoutes` | Define a lazy-loadable route file. |
| `del` | Build a DELETE route. |
| `get` | Build a GET route. |
| `patch` | Build a PATCH route. |
| `post` | Build a POST route. |
| `put` | Build a PUT route. |
| `routes` | Collect route builders, with `delete` for DELETE. |
| `node` | Create the built-in Node HTTP driver. |
| `createHttpServer` | Create a server handle with `listen()` and graceful `close()`. |
| `http` | Create the core HTTP plugin. |
| `generateRouteTypes` | Generate `RouteRegistry` declaration text. |
| `route` | Build a path using the current router binding. |
| `routeFrom` | Build a path from an explicit router. |
| `problemResponse` | Convert a problem object to a `Response`. |
| `toResponse` | Convert handler output to a `Response`. |
| `compilePattern` | Compile and validate a supported path pattern. |
| `negotiateEncoding` | Pick the response encoding from an `Accept-Encoding` header. |
| `compressResponse` | Compress a `Response` with one encoding, applying the skip rules. |
| `parseMultipart` | Stream a `multipart/form-data` body part by part, with limits (`FCT_E124`). |
| `displayFilename` | Reduce a client file name to a display-only label. |
| `escapeHtml` | Escape text for HTML element content and double-quoted attributes. |
| `idempotency` | Create a service-level idempotency runner backed by an `IdempotencyStore`. |
| `ssePoll` | Poll `read(lastEventId)` over SSE and emit `id:` and `event:` frames on changes. |
| `staticFile` | Serve a single file safely under a root directory with custom headers and `missingStatus`. |
| `parseStack` | Parse a V8 stack into `StackFrame`s (`fn`, `file`, `line`, `column`, `external`) without regex backtracking. |
| `prefersHtml` | Whether the first media type in an `Accept` header is `text/html`. |

## Public entry point

`packages/http/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/http`: kernel, router, route builders, node driver, plugin, route helpers.
 * Importing it has no side effects.
 */
export type * from './contracts.ts'

export { createHttpKernel, resolveServerConfig } from './kernel.ts'
export { createRouter, defineController, defineRoutes, del, get, patch, post, put, routes } from './router.ts'
export { compressResponse, negotiateEncoding } from './compression.ts'
export { node } from './driver.ts'
export type { NodeDriverOptions, NodeServer } from './driver.ts'
export { createHttpServer, http } from './plugin.ts'
export { requestLog, serverErrorLog } from './logging.ts'
export type { HttpServer } from './plugin.ts'
export { generateRouteTypes, route, routeFrom } from './route-types.ts'
export { pageHref, withQuery } from './query.ts'
export type { QueryRecord } from './query.ts'
export { problemResponse, toResponse } from './response.ts'
export { escapeHtml, parseStack, prefersHtml } from './dev-error-page.ts'
export type { StackFrame } from './dev-error-page.ts'
export { idempotency } from './route-extras.ts'
export type { IdempotencyRunner, IdempotencyRunnerOptions } from './route-extras.ts'
export { validateInput } from './validation.ts'
export { compilePattern } from './pattern.ts'
export { describeRoutes } from './describe.ts'
export { displayFilename, parseMultipart } from './multipart.ts'
export type { MultipartField, MultipartFile, MultipartOptions, MultipartPart } from './multipart.ts'
export { createBootstrapSseBuffer, formatSseEvent, sse } from './sse.ts'
export type { BootstrapSseBuffer, BootstrapSseBufferOptions, SseEvent, SseOptions, SseSource } from './sse.ts'
export { ssePoll } from './sse-poll.ts'
export type { SsePollOptions } from './sse-poll.ts'
export { staticFile } from './static-file.ts'
export type { StaticFileOptions } from './static-file.ts'
export { CLOSE, createWebSocketServer } from './websocket.ts'
export type { WebSocketConnection, WebSocketHandlers, WebSocketRoute, WebSocketRouteOptions, WebSocketServer } from './websocket.ts'
export { websockets, ws } from './ws-plugin.ts'
export type { WebSocketsOptions } from './ws-plugin.ts'
export type { RouteDescription } from './describe.ts'
```
