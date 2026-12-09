# 6. Core

## Container and `inject()`

No decorators (Node 26 cannot run them without a build, see [§14.6](14-lessons-from-other-frameworks.md#146-node-platform-and-web-standards)). Dependencies are taken through `inject()` in a field: explicit and fully typed.

```ts
import { inject } from '@factoria-js/core'

export class UserService {
  private db = inject(Database)
  private events = inject(Emitter)

  async create(data: NewUser) {
    const user = await User.create(data)
    await this.events.emit('user:created', user)
    return user
  }
}

// manual binding, and replacement in tests
container.singleton(Mailer, () => new SmtpMailer(config('mail.smtp')))
container.swap(Mailer, () => new FakeMailer())
```

**Lifetimes.** A class resolved by `inject()` without an explicit binding is a singleton; use `container.transient(Foo)` for transient. **There is no request scope:** per-request data (user, tenant, locale, trace id) lives in `AsyncLocalStorage` and is read through `ctx` or `currentContext()`, so services stay singletons (see [§14.1](14-lessons-from-other-frameworks.md#141-dependency-injection)).

The container validates the dependency graph at boot:

- **Cycles** are detected and reported with the full path (`A → B → C → A`). There is no `forwardRef()`.
- **Captive dependencies** are rejected: a singleton may not hold a transient service that has `dispose()`.
- Services with `dispose()` or `[Symbol.asyncDispose]` are cleaned up automatically at shutdown, in reverse creation order.
- **Amendment (2026-12-06):** a transient with a disposer that is resolved while a request is active is disposed when that request ends (the HTTP kernel calls `disposeRequestContext()`), not held until shutdown. Singletons are unchanged.

**Command definitions.** `defineCommand()` and its types live in `@factoria-js/core`, so app code can define commands without depending on the CLI package; `@factoria-js/console` re-exports them.

**Process roles.** `createApp({ role })` sets `AppInfo.role` to `'web'` (the default), `'worker'` or `'task'`; background web-process loops can use this to avoid starting in workers and tasks. Queue jobs run inside `container.run()`, so `inject()` works in job handlers; inline workers run only for the `'web'` role.

## Providers and lifecycle

`register → boot → start → ready → shutdown`

```ts
export default defineProvider({
  name: 'billing',
  register(app) { app.container.singleton(Billing, () => new Billing(app.config.get('billing'))) },
  async boot(app) { /* all bindings exist */ },
  async shutdown(app) { /* close connections */ },
})
```

Built-in graceful shutdown: SIGTERM/SIGINT → stop accepting requests → wait for in-flight requests → run each provider's `shutdown` (with a timeout).

## Config and env

```ts
// start/env.ts — read with Node's built-in util.parseEnv (no dotenv),
// validated at boot; on failure the app prints every error and does not start
export default defineEnv({
  PORT: Env.number({ default: 3333 }),
  APP_KEY: Env.secret(),
  DATABASE_URL: Env.url(),
})

config('database.default')   // path and value type are checked by the compiler
```

## Errors

Every HTTP error is sent as **RFC 9457 Problem Details** (`application/problem+json`), identical on every driver. Validation errors include the list of failing fields.
