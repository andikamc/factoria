# 13. Plugin system

Principle: **every official feature is also a plugin.** `@factoria-js/fastify`, `@factoria-js/auth`, and `@factoria-js/template` use the same API as third-party plugins.

## `definePlugin`

```ts
// @acme/factoria-audit
export default definePlugin({
  name: '@acme/audit',
  requires: { factoria: '^1.0', plugins: ['@factoria-js/database', '@factoria-js/auth'] }, // node-semver ranges, incl. || and hyphen ranges
  config: schema.object({ table: schema.string().default('audit_logs') }),

  register({ container, config }) {
    container.singleton(AuditLog, () => new AuditLog(config.table))
  },

  boot({ hooks, extend, container }) {
    const audit = container.make(AuditLog)
    hooks.on('http:response', async (ctx) => audit.record(ctx))
    extend.middleware('audit', () => import('./middleware.js'))
    extend.context('audit', () => audit)                      // ctx.audit
    extend.command(() => import('./commands/audit_prune.js')) // fct audit:prune
    extend.check(() => import('./checks.js'))                 // runs under `fct check`
  },

  async shutdown({ container }) { await container.make(AuditLog).flush() },
})
```

```ts
// factoria.config.ts — registered explicitly; written automatically by `fct add @acme/audit`
export default defineConfig({
  plugins: [fastify(), database(), auth(), audit({ table: 'audit_trail' })],
})
```

## Lifecycle

| Stage | Purpose | Rule |
|---|---|---|
| `register` | Register services in the container | Must not resolve other plugins' services yet |
| `boot` | Attach hooks, middleware, `extend.*` | All services are available |
| `start` | Before the server accepts requests | Warm-up, connection checks |
| `ready` | Server is running | Background work, logging |
| `shutdown` | SIGTERM / SIGINT | Has a timeout; runs in reverse order |

Load order is computed from `requires`. A missing plugin or a dependency cycle stops the app at startup with an error naming the plugin.

## Hooks

- `on`: every listener runs; return values are ignored.
- `filter`: a value is passed from listener to listener and may be changed.
- `intercept`: may short-circuit the flow, e.g. return a cached response directly.

| Area | Hooks |
|---|---|
| App | `app:booting`, `app:booted`, `app:ready`, `app:terminating` |
| HTTP | `http:request`, `http:routeMatched`, `http:beforeHandler`, `http:response` (filter), `http:error`, `http:upgrade` |
| Realtime | `ws:open`, `ws:message`, `ws:close`, `sse:open`, `sse:close` |
| Search | `search:indexing` (filters the document), `search:indexed` |
| Database | `db:query`, `db:slowQuery`, `model:creating/created/updating/updated/deleting/deleted` |
| View | `view:rendering` (filter), `view:rendered` |
| Console | `command:before`, `command:after` |
| Queue | `job:dispatching`, `job:processed`, `job:failed` |

Hooks with a duration (request, query, render, job, command) are built on `TracingChannel` from `node:diagnostics_channel` (stable since Node 26.8), named `factoria:http.request`, `factoria:db.query`, `factoria:view.render`, `factoria:job.process`, `factoria:command.run`. Their events are `start`, `end`, `asyncStart`, `asyncEnd`, and `error`, the same span pattern as Phoenix `:telemetry`. `hooks.on(...)` is only a typed wrapper; APM or OpenTelemetry tools can subscribe to the channels directly without loading Factoria.

## Extension points (`extend.*`)

`middleware` · `context` · `router` · `validator` · `template` · `command` · `check` · `httpDriver` · `dbDriver` · `cacheStore` · `queueDriver` · `mailTransport` · `storageDisk` · `healthCheck` · `generator`

## Types

```ts
declare module '@factoria-js/core' {
  interface ContainerBindings { audit: AuditLog }
  interface HttpContext { audit: AuditLog }
  interface Hooks { 'audit:recorded': [entry: AuditEntry] }
}
```

Plugins **must** ship their own types; `fct check` warns about plugins without type declarations.

## Plugin scope

Plugins are **global** by default. To limit one to a route group, use `router.group({ plugins: [audit()] }, …)`. There is no hidden per-context isolation.

Plugins run with full trust in the app's process. One guard catches a common mistake: a plugin that binds or swaps a core service (Logger, Config, Hooks, Events, EventEmitter, Encrypter, Hasher) during its `register()` or `boot()` fails with `FCT_E028`. The app and its providers may replace core services. Work a plugin defers past its own stage (a hook listener, a timer) is not checked, so the guard is not an isolation boundary.

## Plugin author tooling

- `fct make:plugin @acme/audit`: package skeleton (`definePlugin`, `configure`, tests, README).
- `createTestApp({ plugins: [audit()] })` in `@factoria-js/testing`, with fakes and hook triggers.
- Conformance suites are mandatory for plugins that provide drivers.
- `fct plugin:list`: load order, attached hooks, and what each plugin adds.
- Plugin errors are always prefixed with the plugin name: `[@acme/audit] boot failed: …`.

## Compatibility

- `requires.factoria` is checked at startup; `@factoria-js/core` is a `peerDependency`.
- Plugins only access `PluginContext` (container, hooks, extend, config, logger), never framework internals.
- Plugins are registered explicitly in `factoria.config.ts`; `node_modules` is never auto-scanned.
- The plugin API is covered by the compatibility promise in [§15](15-releases-and-compatibility.md).

## Environments and dependencies

```ts
plugins: [fastify(), database(), { plugin: inspector(), env: ['local'] }]
```

- A plugin with `env` loads only in those environments, so its package can live in `devDependencies` and stay out of production.
- A plugin only **declares** the plugins it needs (`requires.plugins`). It cannot enable or disable other plugins; the application always decides.

## Plugin or middleware?

Use **middleware** for anything that intercepts a request (auth, access logs, rate limiting). Use a **plugin** when you need any of these: load ordering managed by the framework, work unrelated to requests (cron, message subscriptions), or heavy initialization at startup.
