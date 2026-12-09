# 7. HTTP

## Driver contract

```ts
export interface HttpDriver<Native = unknown> {
  readonly name: string
  readonly native: Native                 // http.Server | FastifyInstance | Hono
  listen(kernel: HttpKernel, options: ListenOptions): Promise<AddressInfo>
  close(options?: { timeout?: number }): Promise<void>
  /** Required: stream the body incrementally without buffering (SSE, large downloads). */
  readonly streaming: true
  /** Forward WebSocket upgrade requests to the kernel. Drivers without support fail at boot. */
  upgrade?(kernel: HttpKernel): void
}
```

`HttpKernel` exposes three entry points:

- `kernel.handleNode(req, res)` — for Node-based drivers (`node`, Fastify).
- `kernel.fetch(request): Promise<Response>` — for Fetch API drivers (Hono) and for tests.
- `kernel.handleUpgrade(req, socket, head)` — for WebSocket connections. The WebSocket server lives in `@factoria-js/http`, not in the driver, so behavior is identical on every driver. The HTTP conformance suite tests streaming and upgrade on all three drivers.

| Driver | How it works |
|---|---|
| `node` (built-in) | `node:http` / `node:https` / `node:http2` straight into `handleNode` |
| `fastify` | One catch-all Fastify route → `handleNode`. `driver.native` gives access to Fastify plugins (`@fastify/*`) |
| `hono` | `app.all('*', c => kernel.fetch(c.req.raw))`, served by `@hono/node-server`; Hono middleware still works |

## Choosing a driver

```ts
// factoria.config.ts
import { http } from '@factoria-js/http'
import { fastify } from '@factoria-js/fastify'

export default {
  plugins: [http({ driver: fastify(), port: 3333 })],   // node() is the default; fastify() | hono()
}
```

The driver only adapts the transport: listening, closing, and WebSocket upgrades. Routing, bodies, limits, compression and errors stay in the kernel, so an app behaves the same on all three drivers; one sample app is tested on each, and both extra drivers pass the full HTTP conformance suite.

Today the driver package is installed and registered by hand. When it ships a recipe, `fct add fastify` will do the same steps: detect the package manager, install `@factoria-js/fastify fastify`, add keys to `.env.example`, codemod `factoria.config.ts`, show the diff, ask for confirmation, and print next steps. Recipes are data inside the package, so a team can run its own recipe registry for internal packages (Symfony Flex pattern, [§14.7](14-lessons-from-other-frameworks.md#147-framework-and-tooling-ecosystem)).

## Controllers, routing, validation

```ts
const CreateUser = schema.object({
  name: schema.string().min(2),
  email: schema.string().email(),
})

export default defineController('users', {
  prefix: '/users',
  use: [auth()],
  routes: {
    show: get('/:id', async ({ params }) => {
      const user = await inject(UserService).findOrFail(params.id)   // params.id: string
      return UserResource.make(user)
    }),
    store: post('/', { body: CreateUser }, async ({ body, response }) => {
      const user = await inject(UserService).create(body)            // body: Infer<typeof CreateUser>
      return response.created(UserResource.make(user))
    }),
  },
})
```

- `params`, `query`, and `body` types are derived from the path pattern and the schema, so a handler cannot disagree with its schema.
- Route names come from the controller name + route key (`users.show`, `users.store`), as in AdonisJS v7; the `name` option only overrides it.
- `inject()` works inside handlers because every request runs inside a container context (`AsyncLocalStorage`).
- Route files are also supported (`routes/api.ts`: `router.get('/ping', () => 'pong')`).
- `fct` generates `.factoria/types/routes.d.ts`, so `route('users.show', { id: 1 })` checks the route name and parameters.
- Middleware can be global, per group, or per route; it is ordered and typed (middleware can add properties to `ctx`, e.g. `ctx.auth.user`).
- Routes may declare aliases, with optional deprecation headers; `GroupOptions.errorFormat` is inherited by routes and inner groups unless overridden. `router.on(method, path, options?, handler)` registers a route for a specific method.

## Built-in HTTP behavior

- **Security headers on by default** (built into `@factoria-js/http`, so every app has them without installing `@factoria-js/security`): HSTS, CSP, `X-Content-Type-Options: nosniff`, `X-Frame-Options`, `X-XSS-Protection: 0`. `X-Powered-By` is never sent.
- **Deprecation:** `get('/v1/users', { deprecated: { at, sunset, link } }, …)` sends `Deprecation` (RFC 9745), `Sunset` (RFC 8594), and `Link: <…>; rel="deprecation"`. Boot fails if `sunset` is earlier than `at`. `fct route:list` flags these routes.
- **Idempotency** (`@experimental`): `post('/payments', { idempotent: true }, …)` stores the response per `Idempotency-Key` header in the cache driver and replays it for repeated requests. The check wraps only the handler, after route middleware, so a replay never skips auth and a middleware 4xx is never stored; `scope` should key on the authenticated principal. It stays experimental until the IETF draft becomes an RFC.
- **Tracing:** server spans are named `{method} {http.route}` (e.g. `GET /users/:id`), never the raw path. Attributes follow OpenTelemetry semantic conventions; 4xx is not marked as an error, 5xx is, and client-cancelled requests are not.
- **OpenAPI and client:** `@factoria-js/openapi` builds an OpenAPI document from route schemas through Standard JSON Schema and serves `/docs` in development (off in production by default). `fct generate:client` writes a typed client to a `.ts` file whose types are precomputed, so editors do not re-infer every route.

## Realtime: SSE and WebSocket

Realtime is a core feature. Messages travel through `@factoria-js/broadcast`; routes only open connections.

```ts
// SSE: one-way, server → browser, over plain HTTP
export const progress = get('/exports/:id/progress', ({ params, sse }) =>
  sse.stream(async (send, { lastEventId }) => {
    for await (const p of exportProgress(params.id, { after: lastEventId })) {
      await send({ id: p.seq, event: 'progress', data: p })
    }
  }),
)

// WebSocket: two-way
export const chat = ws('/rooms/:id', {
  message: schema.object({ text: schema.string().max(2000) }),
  open: ({ socket, params }) => socket.join(`room:${params.id}`),
  receive: ({ socket, data, params }) => broadcast.to(`room:${params.id}`).send('chat', data),
})
```

| Aspect | SSE (`sse.stream`) | WebSocket (`ws()`) |
|---|---|---|
| Direction | Server → browser | Two-way |
| Implementation | Fully native: incremental `text/event-stream` response | Handshake and framing written in `@factoria-js/http`. Node 26 ships only a `WebSocket` client, no server **(tested)** |
| Reconnect | Automatic in the browser, resumes from `Last-Event-ID` | Handled by the client |
| Auth | Same as any route (cookie/session/token) | Checked at handshake; `Origin` must match an allow-list |
| Validation | — | Incoming messages are validated against `message`, like `body` |
| Resilience | Periodic comment pings so proxies keep the connection open | Ping/pong, frame size limit, messages-per-second limit |
| Shutdown | Streams close cleanly on SIGTERM | Connections close with code `1001` on SIGTERM |
| Multiple servers | Through `@factoria-js/broadcast` | Through `@factoria-js/broadcast` |

`@factoria-js/broadcast` relays messages between servers: built-in `database` driver (a Redis driver does not exist yet). The `http:upgrade` hook and the `factoria:ws.message` channel are part of the plugin system ([§13](13-plugin-system.md)).
