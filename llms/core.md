# @factoria-js/core

- **Version**: `1.1.0`
- **Directory**: `packages/core`
- **Description**: Factoria core: container, inject(), providers, plugins, hooks, lifecycle, config, env, logger, errors, hashing and encryption

## README

# @factoria-js/core

`@factoria-js/core` provides the application lifecycle and shared runtime primitives: dependency injection, plugins and providers, request context, hooks, validated environment and configuration, logging, cryptography, and framework errors. Its public API is the package entry point (`@factoria-js/core`). Requires Node.js ≥ 26.14.0 and ESM. The examples below are checked against the public exports and types (**tested**).

## 1. Install

Install from GitHub Packages: an app from `fct new` already has `@factoria-js:registry=https://npm.pkg.github.com/` in its `.npmrc`, and needs a GitHub token with `read:packages` in `~/.npmrc`. In this monorepo, use the workspace package directly. The package requires Node.js ≥ 26.14.0. The license is MIT ([`LICENSE`](https://github.com/andikamc/factoria/blob/main/LICENSE)).

## 2. Container and `inject()`

`createContainer()` constructs a container. Concrete zero-argument classes can be resolved without registration; they are singletons by default. Use `singleton()` for a shared factory, `transient()` for a fresh value per resolution, and `instance()` for an existing value. `swap()` replaces a binding and `restore()` reinstates it, which is useful in tests. Dispose the container to release resolved services that implement `dispose()` or `[Symbol.asyncDispose]()`.

The core services bound by `createApp()` (`LoggerToken`, `ConfigToken`, `HooksToken`, `EventsToken`, `EventEmitter`, `EncrypterToken`, `HasherToken`) are guarded against accidental replacement by plugins: a plugin that rebinds or swaps one during its `register()` or `boot()` throws `FCT_E028` naming the plugin and the token. Providers are the application's own code and may replace them (a provider is the place to bind your own `HasherToken` or `EncrypterToken`), and so may the application itself and `swap()` in tests. The check is not an isolation boundary: plugins run with full trust in the application's process, and work a plugin defers past its own stage (for example a hook listener that runs later) is not checked.

`inject()` is for class field initializers resolved by the container, or code running within `container.run()`. It is not a general constructor-parameter injector.

```ts
import { createContainer, inject } from '@factoria-js/core'

class Database {}
class Users {
  database = inject(Database)
}

const container = createContainer()
  .singleton(Database, () => new Database())
  .transient(class RequestMarker {})
const users = container.make(Users)
const sameDatabase = container.make(Database)

container.swap(Database, () => new Database())
container.restore(Database)
await container.dispose()
void users
void sameDatabase
```

A dependency cycle fails during resolution and includes the full path, for example:

```text
FactoriaError [FCT_E001]: Dependency cycle: A → B → C → A
```

## 3. Request context

`createRequestContext()` creates a context with a request ID, start time, and `locals` map. `runWithContext(context, fn)` runs work inside its asynchronous context; `currentContext()` reads the active context. The HTTP package also supplies `ctx.signal`, which is aborted on disconnect or timeout. Use the context helpers where request-local data must follow asynchronous work rather than storing it in singleton services.

A transient that has `dispose()` or `[Symbol.asyncDispose]()` and is resolved while a request context is active is disposed when that request ends, not at shutdown. The HTTP kernel calls `disposeRequestContext(context)` after the response is produced; it runs the disposers in reverse creation order, and a failing disposer is logged rather than thrown. Outside a request, transients with a disposer are disposed at shutdown as before. `registerContextDisposable(context, dispose)` adds a disposer to a context yourself, for work outside the container; a second `disposeRequestContext()` call on the same context does nothing.

```ts
import { createRequestContext, currentContext, runWithContext } from '@factoria-js/core'

const requestContext = createRequestContext({ requestId: 'req-1' })
await runWithContext(requestContext, async () => {
  currentContext()?.locals.set('tenant', 'north')
})
```

### Per-request memo

`memo(key, compute)` runs `compute` once per key for the lifetime of the current request context and hands every later — or concurrent — caller in that request the same promise. Use it for work a request repeats: permission checks, the current user's roles, a settings row. There is no TTL; the value disappears with the context.

Outside a request context (a queue worker between jobs, a script, a boot hook) `memo` **does not cache**: it just computes, so nothing leaks from one user to the next. A computation that rejects is forgotten, so a later call in the same request tries again.

```ts
import { createRequestContext, memo, runWithContext } from '@factoria-js/core'

let queries = 0
const canEdit = (userId: number): Promise<boolean> =>
  memo(`perm:edit:${userId}`, async () => {
    queries++ // e.g. SELECT … FROM permissions
    return true
  })

await runWithContext(createRequestContext(), async () => {
  await Promise.all([canEdit(1), canEdit(1), canEdit(1)])
  await canEdit(1)
})
console.log(queries) // 1: one query for the whole request

await canEdit(1)
await canEdit(1)
console.log(queries) // 3: no context, no caching
```

### Actor

`setActor({ id, type?, name? })` records who is acting in the current request (it throws `FCT_E005` outside one); `currentActor()` reads it back, or returns `undefined`. Only `id`, `type` and `name` are kept, as a frozen copy, so the actor stays serializable: `@factoria-js/queue` stores it with every job dispatched in the request and restores it in the worker, so audit columns stay filled in background jobs. `createRequestContext({ actor })` starts a context with an actor already set.

```ts
import { createRequestContext, currentActor, runWithContext, setActor } from '@factoria-js/core'

await runWithContext(createRequestContext(), async () => {
  setActor({ id: 42, type: 'user', name: 'Ana' })
  console.log(currentActor()?.id) // 42
})
console.log(currentActor()) // undefined: no context
```

## 4. Providers and lifecycle

Providers use `defineProvider({ name, register, boot, start, ready, shutdown })`. The application lifecycle is `register → boot → start → ready → shutdown`. Register services during `register`; resolving another binding at that stage is rejected. Shutdown runs in reverse registration order and disposes the container.

```ts
import { createApp, defineProvider, InjectionToken } from '@factoria-js/core'

const metricsEnabled = new InjectionToken<boolean>('metrics.enabled')
const metrics = defineProvider({
  name: 'metrics',
  register({ container }) {
    container.instance(metricsEnabled, true)
  },
  ready({ logger }) {
    logger.info('Metrics provider ready')
  },
})

const app = createApp({ providers: [metrics], processEnv: {} })
await app.run()
await app.shutdown()
```

Pass `role` to `createApp({ role })` to declare the process role (`'web'`, `'worker'`, or `'task'`, default `'web'`). It is exposed on `app.role`, `AppContext.role` and `PluginContext.app.role`, and decides which in-process background loops start:

| Role | In-process loops started | Typical use |
|---|---|---|
| `'web'` (default) | HTTP server and web-process loops (e.g. `@factoria-js/queue`'s `inlineWorker`) | Web / API server |
| `'worker'` | None (dedicated worker entrypoint runs its own loop, e.g. `runWorker(app)`) | Queue worker (`bin/worker.ts`) |
| `'task'` | None | One-off CLI commands, migrations, scheduled task runs (`fct schedule:run`), tests |

## 5. Plugins

`definePlugin()` creates a plugin factory. Register plugin instances explicitly through `createApp({ plugins: [...] })` or the application configuration. `requires` expresses Factoria API and plugin dependencies. The optional Standard Schema config validates options before `register`; lifecycle hooks receive only the public `PluginContext` (`container`, `hooks`, `extend`, `config`, `logger`, `app`). Do not resolve services during `register`.

```ts
import { createApp, definePlugin } from '@factoria-js/core'

class AuditLog {
  readonly entries: string[] = []
}

const audit = definePlugin({
  name: '@acme/audit',
  requires: { factoria: '^1.0' },
  register({ container }) {
    container.singleton(AuditLog)
  },
  boot({ container, hooks, extend }) {
    const log = container.make(AuditLog)
    hooks.on('app:ready', () => {
      log.entries.push('ready')
    })
    extend.command({ name: 'audit:prune', description: 'Prune audit records' })
    extend.context('audit', () => log)
  },
})

const app = createApp({ plugins: [audit()], processEnv: {} })
await app.run()
await app.shutdown()
```

`plugins` may also be a function of the validated env. It receives the values parsed by `env` (an empty object when no `env` is set) and returns the plugin list, so a plugin can be chosen from configuration. A throw from the function fails `register()`.

<!-- no-test -->
```ts
import { createApp, defineEnv, Env } from '@factoria-js/core'

const app = createApp({
  env: defineEnv({ AUDIT: Env.boolean({ default: false }) }),
  plugins: (env) => (env.AUDIT === true ? [audit()] : []),
})
```

## 6. Hooks and tracing channels

Hooks run sequentially in registration order. `on()` invokes every listener and ignores return values; `filter()` passes a value through listeners; `intercept()` stops at the first non-`undefined` result. Unsubscribe functions remove listeners.

The five `node:diagnostics_channel` tracing channel names are:

| Export key | Channel |
|---|---|
| `TRACING_CHANNELS.httpRequest` | `factoria:http.request` |
| `TRACING_CHANNELS.dbQuery` | `factoria:db.query` |
| `TRACING_CHANNELS.viewRender` | `factoria:view.render` |
| `TRACING_CHANNELS.jobProcess` | `factoria:job.process` |
| `TRACING_CHANNELS.commandRun` | `factoria:command.run` |

A subscriber needs no Factoria import. Node’s `tracingChannel()` publishes phase channels with the `tracing:` prefix:

```ts
import { subscribe, unsubscribe } from 'node:diagnostics_channel'

const channel = 'tracing:factoria:http.request:start'
const onStart = (message: unknown): void => {
  console.log('HTTP request span started', message)
}
subscribe(channel, onStart)
// When finished observing:
unsubscribe(channel, onStart)
```

## 7. Env and config

`defineEnv()` declares validated environment rules using `Env.string()`, `Env.number()`, `Env.boolean()`, `Env.url()`, `Env.secret()`, `Env.enum()`, `Env.list()` (comma-separated, or `separator`; items trimmed, empty items dropped) or `Env.json({ schema?, secret? })` (parsed with `JSON.parse`, optionally validated against a synchronous `StandardSchemaV1` `schema`, and masked in errors and `.env.example` when `secret: true`; failures are reported as `FCT_E010`). `loadEnv()` reads `.env`, then `.env.[APP_ENV]`, then process values (process values win). Passing the definition to `createApp({ env })` validates it during registration. Augment `EnvValues` to type `env('KEY')`.

Every rule accepts optional `description` (one line) and `group` (a section heading). `fct env:example` writes them into `.env.example` with the rule's default, and leaves a secret's value empty. Parsing does not change.

`defineConfig()` types an application config object. Config files under `config/*.ts` are loaded when `createApp` is given a root directory (unless disabled); inline `config` merges over them. `config(path)` reads the current application’s validated config; augment `Config` to type allowed paths.

```ts
import { Env, config, createApp, defineEnv, env } from '@factoria-js/core'

declare module '@factoria-js/core' {
  interface EnvValues {
    PORT: number
  }
  interface Config {
    app: { name: string }
  }
}

const environment = defineEnv({ PORT: Env.number({ default: 3333, int: true }) })
const app = createApp({ env: environment, config: { app: { name: 'catalog' } }, processEnv: {} })
await app.register()
const port: number = env('PORT')
const name: string = config('app.name')
void port
void name
```

## 8. Logger and redaction

`createLogger()` writes one JSON record per line to its destination (stdout by default). Configure the level, bindings, destination, and additional redaction keys or dotted paths. Password, `passphrase`, `dbpass`, word-boundary `pass` and `pwd` (without matching harmless words such as `passengers`, `compass`, or `bypass`), secret, token, authorization, cookie, API-key, and related keys are redacted by default, case-insensitively at any depth.

`redact(value, extraPaths?, limits?)` returns the same redacted copy for any value. `limits` takes optional `maxDepth` (default 20), `maxArray` (keep the first N items) and `maxString` (cut longer strings to N characters followed by `…`); omitted limits keep the defaults. `redactText(text, { maxLength?, stripQuery?, secrets? })` masks sensitive `key=value` and `key: value` pairs and URL passwords in free text, optionally strips URL query strings (`stripQuery: true`) and masks exact `secrets` strings, and cuts the result to `maxLength` when given.

```ts
import { createLogger } from '@factoria-js/core'

const logger = createLogger({ level: 'info', redact: ['user.ssn'] })
logger.info({ password: 'hidden', user: { ssn: 'hidden' } }, 'Sign-in')
```

## 9. Encryption and hashing

`createEncrypter()` uses AES-256-GCM. Keys must be `base64:` followed by 32 random bytes; `purpose` is authenticated with the ciphertext. Decryption may try configured previous keys for rotation. `createHasher()` uses Argon2id and returns PHC strings; verification uses constant-time comparison and `verifyAndRehash()` can produce an updated hash.

```ts
import { createEncrypter, createHasher } from '@factoria-js/core'

const key = `base64:${Buffer.alloc(32, 7).toString('base64')}`
const encrypter = createEncrypter({ key })
const sealed = encrypter.encrypt('value', 'session-cookie')
const plain = encrypter.decrypt(sealed, 'session-cookie')

const hasher = createHasher()
const hash = await hasher.make('correct horse battery staple')
const valid = await hasher.verify(hash, 'correct horse battery staple')
void plain
void valid
```

## 10. Errors

`FactoriaError` carries a stable `FCT_E*` code, status, optional cause and metadata. `isFactoriaError()` narrows framework errors, `explain()` returns the registered code description, `errorFields(error, { stack? })` returns a log-safe `{ name, message, code? }` summary (omitting `stack` unless `{ stack: true }`), and `toProblemDetails()` converts an error into the RFC 9457 Problem Details shape. HTTP responses use `application/problem+json` and omit internal error details unless the error is exposed or debug mode permits it.

```ts
import { FactoriaError, toProblemDetails } from '@factoria-js/core'

const error = new FactoriaError('FCT_E040', 'Record not found')
const problem = toProblemDetails(error, { requestId: 'req-1' })
```

```json
{
  "type": "urn:factoria:error:FCT_E040",
  "title": "Not Found",
  "status": 404,
  "detail": "Record not found",
  "code": "FCT_E040",
  "requestId": "req-1"
}
```

## 11. Resources and stall watchdog

`containerMemoryBytes()` returns the container memory limit, or total memory when there is none (Node reports `constrainedMemory()` as 0 or above physical memory without a cgroup limit). `memoryLimitBytes()` also caps it by the V8 heap limit, and `availableCpus()` returns the CPUs the process may use. All three read the live values on every call, so a pod resize is picked up. `scaleFromBaseline()` scales a base value by a factor and clamps it to a range. Pass a `MemoryProbe` to any of them to test without the real process.

```ts
import { availableCpus, containerMemoryBytes, memoryLimitBytes, scaleFromBaseline } from '@factoria-js/core'

const concurrency = scaleFromBaseline(4, availableCpus(), 1, 32)
const rowBudget = Math.floor((memoryLimitBytes() * 0.25) / 4096)
const limit = containerMemoryBytes()
```

`formatBytes(bytes, { standard? })` formats a finite byte count with IEC (`'iec'`, default, `B` to `TiB`) or SI (`'si'`, `B` to `TB`) units, preserving negative signs (for example `-1.5 KiB` or `1.5 KB`), and throws `RangeError` for `NaN` or non-finite input. `formatDuration(ms)` formats a non-negative duration as `850 ms`, `1.5 s`, `5 min 0 s` or `1 h 5 min` and throws a `RangeError` for negative, NaN or non-finite input.

`StallWatchdog` aborts its `signal` with `FCT_E138` when `touch()` has not been called for `stallMs`. Pass the signal to the work it guards (a query, an upload, a job); `touch(stage)` records progress and names the step in the error's `meta.stage`. Dispose it when the work ends.

```ts
import { StallWatchdog } from '@factoria-js/core'

using dog = new StallWatchdog(30_000)
const rows = [1, 2, 3]
for (const row of rows) {
  if (dog.signal.aborted) break
  dog.touch('write row')
}
```

### Temporary directories, abortable waits and bounded concurrency

`withTempDir(prefix, work, { dir? })` creates a directory under `dir` (default `os.tmpdir()`), passes its path to `work` and removes the directory recursively afterwards, also when `work` throws. It resolves with `work`'s result.

`withAbort(signal, promise)` settles like `promise`, but rejects with `signal.reason` as soon as the signal aborts. It also rejects with `signal.reason` when `promise` fails after an abort. The abort listener is always removed.

`mapConcurrent(items, limit, fn, { signal? })` runs `fn(item, index)` with at most `limit` items in flight and resolves with the results in input order. The first failure stops new items, waits for the ones in flight and rejects with that error. An abort stops new items and rejects with `signal.reason` at once. It throws a `RangeError` when `limit` is not a positive integer.

```ts
import { mapConcurrent, withTempDir } from '@factoria-js/core'
import { writeFile } from '@factoria-js/support/fs/promises'
import { join } from 'node:path'

export async function exportAll(ids: readonly number[]): Promise<string[]> {
  return withTempDir('export-', async (dir) => {
    return mapConcurrent(ids, 4, async (id) => {
      const file = join(dir, `${id}.txt`)
      await writeFile(file, `row ${id}`)
      return file
    })
  })
}
```

`sleep(ms, { signal? })` waits `ms` milliseconds and resolves early (never rejecting) if `signal` aborts. `batchAsync(iterable, size)` groups an async or sync iterable into arrays of up to `size` items.

`defineCommand(name, definition)` defines a typed CLI command for plugins (`extend.command(...)`) and apps without requiring `@factoria-js/console` as a runtime dependency (`@factoria-js/console` re-exports the same helper and types).

## 12. Reference

Value exports from `@factoria-js/core`:

| Export | Purpose |
|---|---|
| `ERROR_CODES` | Stable framework error code registry and descriptions. |
| `availableCpus` | CPUs this process may use, read on every call. |
| `containerMemoryBytes` | Container memory limit, or total memory when there is none. |
| `memoryLimitBytes` | The smaller of the container limit and the V8 heap limit. |
| `scaleFromBaseline` | Scale a base value by a factor, rounded and clamped to a range. |
| `StallWatchdog` | Abort work whose progress stops for a set time (`FCT_E138`). |
| `withTempDir` | Run work with a temporary directory that is always removed. |
| `withAbort` | Reject a promise with `signal.reason` when the signal aborts. |
| `sleep` | Wait `ms` milliseconds, resolving early if `signal` aborts. |
| `batchAsync` | Group an async or sync iterable into fixed-size array batches. |
| `mapConcurrent` | Map items with a concurrency limit, in input order, stopping on the first failure or abort. |
| `FACTORIA_API_VERSION` | Plugin API compatibility version. |
| `TRACING_CHANNELS` | Public tracing channel names. |
| `FactoriaError` | Framework error class with code and metadata. |
| `errorFields` | Extract `{ name, message, code? }` (and optional `stack`) safely for logs. |
| `defineCommand` | Define a CLI command with typed arguments and flags. |
| `explain` | Look up error-code information. |
| `isFactoriaError` | Type guard for framework errors. |
| `pluginError` | Add plugin context to a lifecycle error. |
| `toProblemDetails` | Convert an error to Problem Details. |
| `InjectionToken` | Create a typed non-class DI token. |
| `createContainer` | Create a DI container. |
| `inject` | Resolve from the active container context. |
| `createRequestContext` | Create per-request context data. |
| `currentContext` | Read the active request context. |
| `currentActor` | Read who is acting in the current request or job. |
| `setActor` | Set who is acting for the rest of the current request. |
| `memo` | Compute a value once per request context (no caching outside one). |
| `markRequestBound` | Mark a service as request-bound. |
| `requireContext` | Require an active context. |
| `runWithContext` | Run asynchronous work with a request context. |
| `warnIfCaptured` | Detect captured request-bound services. |
| `createHookRegistry` | Create a typed hook registry. |
| `traceAsync` | Run async work inside a Factoria tracing span. |
| `tracingChannels` | Access the published Node tracing channels. |
| `EventEmitter` | Create the typed application event emitter. |
| `createLogger` | Create a structured, redacting JSON logger. |
| `Env` | Build environment variable rules. |
| `defineEnv` | Define and type an environment schema. |
| `env` | Read a validated environment value. |
| `loadEnv` | Load and validate environment values. |
| `config` | Read a value from the active app config. |
| `createConfigRepository` | Create a read-only config repository. |
| `defineConfig` | Type a `factoria.config.ts` value. |
| `loadConfigDir` | Load config files from a directory. |
| `mergeConfig` | Safely deep-merge config trees. |
| `createEncrypter` | Create an AES-256-GCM encrypter. |
| `createHasher` | Create an Argon2id password hasher. |
| `definePlugin` | Define a plugin factory. |
| `defineProvider` | Define a provider. |
| `resolvePluginOrder` | Resolve and validate plugin load order. |
| `satisfiesRange` | Check a version against a node-semver range (`^ ~ < <= > >= =`, x-ranges, `\|\|`, hyphen ranges, prereleases); `undefined` when unparseable. |
| `createExtensionRegistry` | Create the application extension registry. |
| `ConfigToken` | Typed token for the config repository. |
| `EncrypterToken` | Typed token for the encrypter. |
| `EventsToken` | Typed token for the event emitter. |
| `HasherToken` | Typed token for the password hasher. |
| `HooksToken` | Typed token for the hook registry. |
| `LoggerToken` | Typed token for the logger. |
| `RootDirToken` | Typed token for the application's root directory. |
| `formatBytes` | Format a byte count with IEC units (`B` to `TiB`). |
| `formatDuration` | Format a duration in milliseconds as a short readable string. |
| `redact` | Return a redacted copy of a value, with optional depth, array and string limits. |
| `redactText` | Mask secrets in free text and optionally cut it to a maximum length. |
| `createApp` | Create an application and its lifecycle. |

## Public entry point

`packages/core/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/core`. Internals (`containerControl`, `withOwner`, `setCurrentEnv`,
 * `setCurrentConfig`, `listExtensions`, `validatePluginConfig`) are not exported.
 */
export type * from './contracts.ts'
export { ERROR_CODES, FACTORIA_API_VERSION, TRACING_CHANNELS } from './contracts.ts'
export { availableCpus, containerMemoryBytes, memoryLimitBytes, scaleFromBaseline } from './resources.ts'
export { StallWatchdog } from './watchdog.ts'
export { formatBytes, formatDuration } from './format.ts'
export type { FormatBytesOptions } from './format.ts'
export { batchAsync, mapConcurrent, sleep, withAbort, withTempDir } from './async.ts'

export { FactoriaError, errorFields, explain, isFactoriaError, pluginError, toProblemDetails } from './errors.ts'
export type { ErrorFields, ErrorFieldsOptions } from './errors.ts'
export { defineCommand } from './command.ts'
export type {
  ArgDefinition,
  Command,
  CommandContext,
  CommandDefinition,
  FlagDefinition,
  FlagType,
  FlagValue,
  FlagsShape,
  GlobalFlags,
  InferFlags,
  Output,
} from './command.ts'
export { deprecate, deprecated } from './deprecation.ts'
export type { DeprecationInfo } from './deprecation.ts'
export { InjectionToken, createContainer, inject } from './container.ts'
export {
  createRequestContext,
  currentActor,
  currentContext,
  disposeRequestContext,
  markRequestBound,
  registerContextDisposable,
  requireContext,
  runWithContext,
  setActor,
  warnIfCaptured,
} from './context.ts'
export type { Actor } from './context.ts'
export { memo } from './memo.ts'
export { singleFlight } from './single-flight.ts'
export type { SingleFlightOptions } from './single-flight.ts'
export { createHookRegistry } from './hooks.ts'
export { setTracePropagator, traceAsync, traceCarrier, tracingChannels, withTraceCarrier } from './tracing.ts'
export type { TracePropagator } from './tracing.ts'
export { EventEmitter } from './events.ts'
export { createLogger, redact, redactText } from './logger.ts'
export type { RedactLimits, RedactTextOptions } from './logger.ts'
export { Env, defineEnv, env, loadEnv } from './env.ts'
export type { BooleanOptions, JsonOptions, ListOptions, NumberOptions, SecretOptions, StringOptions, UrlOptions } from './env.ts'
export { config, createConfigRepository, defineConfig, loadConfigDir, mergeConfig } from './config.ts'
export { createEncrypter, createHasher } from './crypto.ts'
export { definePlugin, defineProvider, resolvePluginOrder, satisfiesRange } from './plugins.ts'
export type { ResolvedPlugin } from './plugins.ts'
export { createExtensionRegistry } from './extensions.ts'
export { ConfigToken, EncrypterToken, EventsToken, HasherToken, HooksToken, LoggerToken, RootDirToken, createApp } from './application.ts'
```
