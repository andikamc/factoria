# @factoria-js/testing

- **Version**: `1.1.0`
- **Directory**: `packages/testing`
- **Description**: Factoria testing: createTestApp, in-process HTTP test client, fake time, events fake, hook recording

## README

# @factoria-js/testing

Test helpers for Factoria apps and plugins, built on `node:test`: `createTestApp`, an in-process HTTP test client, fake time, an events fake, hook recording, and log capture.

Fakes live in the packages they fake: `@factoria-js/mail` (`fake()` transport with `assertSent`), `@factoria-js/queue` (`fake()` with `assertDispatched`), `@factoria-js/http-client` (`client.fake()` and `preventStrayRequests()`). Real database engines for tests come from `@factoria-js/database/conformance` (`startEngine()`, docker CLI). Per-test database transactions are not provided yet.

## 1. Install

Inside this monorepo, add it as a dev dependency of the package that runs the tests:

```json
{ "devDependencies": { "@factoria-js/testing": "workspace:*" } }
```

`@factoria-js/core` is a peer dependency. `@factoria-js/http` is an optional peer: only `testApp.http` and `testApp.kernel()` need it, and it is loaded on first use.

## 2. `createTestApp`

`createTestApp(options)` creates an app with test defaults, runs `register → boot → start → ready`, and returns a handle. Use `await using` so the app shuts down when the test ends.

| Default | Value |
|---|---|
| `name` | `test-app` |
| `environment` | `test` |
| `debug` | `false` |
| `processEnv` | `{}` (the real environment is never read) |
| Logger | captured in `testApp.logs` at level `debug` |

Every other `createApp` option (`plugins`, `providers`, `config`, `env`, `shutdownTimeout`, …) is passed through, and caller values override the defaults.

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { definePlugin } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'

const greeter = definePlugin({
  name: '@acme/greeter',
  boot({ hooks, logger }) {
    hooks.on('app:ready', () => logger.info('greeter ready'))
  },
})

test('the plugin installs and logs when the app is ready', async () => {
  await using testApp = await createTestApp({ plugins: [greeter()] })
  assert.equal(testApp.app.state, 'ready')
  assert.equal(testApp.hooks.count('app:ready'), 1)
  assert.equal(testApp.logs.find('info', 'greeter ready').length, 1)
})
```

| Member | What it does |
|---|---|
| `app` | The `Application` |
| `logs` | Captured log lines: `records`, `find(level, text?)`, `clear()` |
| `hooks` | Every `on` emission since the app was created: `calls(name)`, `count(name)`, `clear()`. Emissions through route-scoped emitters are included |
| `events` | Records `app.events`: `emitted(event)`, `assertEmitted(event, match?)`, `assertNotEmitted(event)` |
| `http` | In-process HTTP client (see §3) |
| `kernel()` | The HTTP kernel behind `http`, created once |
| `listen(options?)` | Start a real HTTP server (`{ url, close() }`) on a random port; closed by `close()` too |
| `swap(token, factory)` | `container.swap()` that `close()` undoes |
| `emit(name, ...args)` | Fire a hook as the framework would |
| `close()` | Shut down; returns the shutdown result. Idempotent, and run by `await using` |

`start: false` stops after `register()`, for tests of register-time behaviour. If startup throws, the app is shut down and the original error is rethrown.

`replacePlugins` swaps entries in `plugins` (after resolving the array or `plugins(env)` function) by plugin name, and throws when a key names an unknown plugin.

`setup(app)` runs after the app has started and before `createTestApp` resolves, so a test can prepare state, for example by running the database migrations. If it throws, the app is shut down and the error is rethrown.

<!-- file: migrations.ts -->
```ts
import { defineMigration } from '@factoria-js/database'

export const migrations = {
  '0001_create_posts': defineMigration({
    up({ schema }) {
      schema.createTable('posts', (t) => {
        t.increments()
        t.string('title', 120)
      })
    },
    down({ schema }) {
      schema.dropTable('posts')
    },
  }),
}
```

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMigrator, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'
import { migrations } from './migrations.ts'

const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })

test('the schema is ready before the test runs', async () => {
  await using testApp = await createTestApp({
    plugins: [database(config)],
    setup: async (app) => {
      await createMigrator({ database: app.container.make('db'), migrations }).migrate()
    },
  })
  assert.equal(await testApp.app.container.make('db').schema.hasTable('posts'), true)
})
```

## 3. HTTP test client

`testApp.http` sends requests straight to `kernel.fetch`; no socket is opened. Add routes with `routes`, or install the `http()` plugin: its routes and server config are reused. With `@factoria-js/auth` and `@factoria-js/session` installed, `testApp.http.withCookies().actingAs(user, { guard? })` signs in through the real session guard and stores the regenerated cookie in that client's jar. `actingAs()` is available only on cookie clients returned by `createTestApp`; it uses a random test-only route and a one-time header token, and production `createApp()` does not mount that route. Token guards cannot sign in this way.

```ts
import { test } from 'node:test'
import type { HttpContext } from '@factoria-js/core'
import { schema } from '@factoria-js/validator'
import { createTestApp } from '@factoria-js/testing'

const CreateUser = schema.object({ name: schema.string().min(2), email: schema.string().email() })

test('POST /users validates the body', async () => {
  await using testApp = await createTestApp({
    routes: (router) => {
      router.post('/users', { body: CreateUser }, ({ body, response }) => response.created({ name: body.name }))
      router.get('/users/:id', (ctx: HttpContext) => ({ id: ctx.params.id }))
    },
  })

  ;(await testApp.http.post('/users', { json: { name: 'Ana', email: 'ana@example.com' } }))
    .assertStatus(201)
    .assertJson({ name: 'Ana' })

  ;(await testApp.http.post('/users', { json: { name: 'A' } })).assertProblem(422, 'FCT_E042')
  ;(await testApp.http.get('/missing')).assertProblem(404, 'FCT_E040')
})
```

| Request option | Meaning |
|---|---|
| `json` | JSON body with `content-type: application/json` |
| `form` | `application/x-www-form-urlencoded` body |
| `multipart` | `multipart/form-data` `FormData` body from `{ fields?, files? }` |
| `body` | Raw body; set `content-type` yourself |
| `query` | Appended to the URL; arrays repeat the key |
| `headers`, `signal` | As in `fetch` |

Only one of `json`, `form`, `multipart`, and `body` may be set. `withHeaders(headers)` returns a client that adds those headers to every request, for example an auth token.

`withCookies()` returns a client with a cookie jar. It stores each `Set-Cookie` name and value, deletes a cookie on `Max-Age=0` or a past `Expires`, and sends the stored cookies on later requests. `Path`, `Domain`, and `Secure` are ignored. `cookies()` returns the current jar, and an explicit `cookie` header wins over the jar. The cookie client also provides `csrfFrom(path, field = '_csrf')`, which GETs a page and extracts a hidden input value (throwing a clear error when absent), and `postForm(path, form, { csrf? })`, which posts `application/x-www-form-urlencoded` with either a literal token string or `{ from, field? }`.

```ts
import { test } from 'node:test'
import { createTestApp } from '@factoria-js/testing'

test('a session cookie is replayed', async () => {
  await using testApp = await createTestApp({
    routes: (router) => {
      router.post('/login', () => {
        const response = new Response('ok')
        response.headers.append('set-cookie', 'sid=abc; HttpOnly')
        return response
      })
      router.get('/me', ({ headers }) => ({ cookie: headers.get('cookie') }))
    },
  })
  const client = testApp.http.withCookies()
  await client.post('/login')
  ;(await client.get('/me')).assertJson({ cookie: 'sid=abc' })
})
```

`stream(path, options?)` sends a GET and resolves the raw `Response` without reading the body, so a test can read server-sent events chunk by chunk. The test must read or cancel the body. `readStreamUntil(response, match, { timeoutMs? })` reads chunks incrementally until `match` (`string` or `RegExp`) appears, then cancels the rest of the stream.

`assertSameResponse(actual, expected, options?)` compares status, selected headers (default `['content-type', 'location']`), and JSON or text bodies after normalizing `volatileKeys`, `volatilePatterns`, and `literals` to `<volatile>`.

Each `TestResponse` has `status`, `headers`, `text`, `json()`, and the raw `Response`. The assertions return the response, so they chain, and their failure messages include the method, path, status, and the start of the body:

| Assertion | Passes when |
|---|---|
| `assertStatus(status)` | The status matches |
| `assertProblem(status, code?)` | `content-type` is `application/problem+json`, and `status` and `code` match |
| `assertHeader(name, value?)` | The header is present; equal to a string; or matching a `RegExp` |
| `assertJson(expected)` | Every key in `expected` matches the body, recursively; arrays must have the same length |

`createTestClient(fetch)` builds the same client around any `(request) => Promise<Response>` function.

## 7. Temporary directories

`tempDir(prefix?)` creates a directory under the OS temp folder. With `await using`, disposal removes it and everything in it.

```ts
import assert from 'node:assert/strict'
import { access } from '@factoria-js/support/fs/promises'
import { test } from 'node:test'
import { tempDir } from '@factoria-js/testing'

test('the directory exists until the scope ends', async () => {
  await using dir = await tempDir('upload-')
  await access(dir.path)
  assert.match(dir.path, /upload-/)
})
```

## 7a. Golden files and a fake HTTP server

`expectGolden(file, value, options?)` compares `value` with a JSON file. The canonical form sorts object keys recursively, drops `undefined`, writes bigint as a string, applies `toJSON`, and uses a 2-space indent with a trailing newline. When the file is missing, or when `FCT_UPDATE_GOLDEN=1` (or `{ update: true }`) is set, the file is written instead. A mismatch throws an `AssertionError` that names the file and `FCT_UPDATE_GOLDEN=1`.

`fakeHttpServer(handler?)` starts a real HTTP server on `127.0.0.1` with a random port. Each request is recorded in `requests` (method, url, headers, body) and passed to `handler` as a `Request`; without a handler every request gets 404. Call `close()`, or use `await using`, to stop it.

```ts
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { expectGolden, fakeHttpServer, tempDir } from '@factoria-js/testing'

test('the client posts JSON and the payload matches the golden file', async () => {
  await using dir = await tempDir('golden-')
  await using server = await fakeHttpServer(() => new Response('ok', { status: 201 }))
  await fetch(`${server.url}/orders`, { method: 'POST', body: '{"id":1}' })
  assert.equal(server.requests[0]?.method, 'POST')
  await expectGolden(join(dir.path, 'order-request.json'), { method: server.requests[0]?.method, body: new TextDecoder().decode(server.requests[0]?.body) })
})
```

In a real suite, keep golden files under your test folder and commit them; the example uses a temporary directory so it leaves nothing behind.

## 4. Fake time

`fakeTime()` drives `node:test` `mock.timers`. Pass `t.mock` to tie it to one test, and use `using` so the real timers come back.

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeTime } from '@factoria-js/testing'

test('a token expires after 15 minutes', (t) => {
  using time = fakeTime({ mock: t.mock })
  let expired = false
  setTimeout(() => (expired = true), 15 * 60_000)
  time.advance('14m')
  assert.equal(expired, false)
  time.advance('1m')
  assert.equal(expired, true)
  assert.equal(time.now().toISOString(), '2026-01-01T00:15:00.000Z')
})
```

| Method | What it does |
|---|---|
| `now()` | Current fake time. It starts at `2026-01-01T00:00:00.000Z` unless `now` is given |
| `advance(by)` | Milliseconds or `'500ms'`, `'30s'`, `'15m'`, `'2h'`, `'1d'`; runs the timers that fall due |
| `set(to)` | Jumps without running timers in between |
| `runAll()` | Runs every pending timer |
| `restore()` | Brings back the real timers and clock; idempotent |

`mock.timers.runAll()` in Node cannot run a timer that `set()` has already jumped past, so schedule such timers after the jump.

## 5. Recorders without an app

`recordHooks(registry)`, `fakeEvents(emitter, { swallow? })`, and `captureLogs(level?)` work on any hook registry, event emitter, or logger. Each recorder has `stop()`, which puts the original `emit` back.

`logs.waitFor(level, text?, { timeoutMs? })` resolves with the first matching log line, now or once one is written, so a test of background work does not poll `find` by hand. It rejects with an `Error` after `timeoutMs` (default 2000). The timer never keeps the process alive, and `clear()` leaves a pending wait alone.

## 6. Polling, database doubles, and isolated runs

`waitFor(condition, { timeoutMs = 1000, intervalMs = 10, message? })` polls `condition` until it returns a value other than `false`, `null`, or `undefined`. Errors thrown by `condition` are retried until the timeout expires and attached as `cause`.

`fakeDatabase({ dialect?, query?, stream?, transaction? })` returns a typed `Database` whose unstubbed methods throw clear errors while recording every `{ sql, bindings }` call in `queries`. `spyDatabase(db)` wraps a real `Database` to record queries while delegating.

`runIsolated(script, args?, { maxOldSpaceSizeMb?, timeoutMs? })` spawns `process.execPath` (optionally with `--max-old-space-size`) and resolves `{ code, stdout, stderr, ms }`.

```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertSameResponse, fakeDatabase, waitFor } from '@factoria-js/testing'

test('waitFor, assertSameResponse, and fakeDatabase work together', async () => {
  const db = fakeDatabase({
    query: async () => ({ rows: [{ ok: true }], rowCount: 0, insertId: undefined }),
  })
  const res = await db.query('SELECT 1')
  assert.equal(res.rows[0]?.ok, true)
  assert.equal(db.queries.length, 1)

  let ready = false
  setTimeout(() => {
    ready = true
  }, 15)
  assert.equal(await waitFor(() => ready), true)

  await assertSameResponse(
    Response.json({ id: 'a', ok: true }),
    Response.json({ id: 'b', ok: true }),
    { volatileKeys: ['id'] },
  )
})
```

## 7. Reference

| Export | Kind | Purpose |
|---|---|---|
| `createTestApp` | function | Boot an app for a test (§2) |
| `createTestClient` | function | HTTP test client around a fetch function (§3) |
| `assertSameResponse` | function | Compare two responses with volatile parts normalized (§3) |
| `readStreamUntil` | function | Read a streamed `Response` until a match appears (§3) |
| `expectGolden` | function | Compare a value against a canonical JSON golden file (§7a) |
| `fakeHttpServer` | function | Recording HTTP server on `127.0.0.1` (§7a) |
| `tempDir` | function | Disposable temporary directory (§7) |
| `fakeTime` | function | Fake timers and clock (§4) |
| `recordHooks` | function | Record hook emissions (§5) |
| `fakeEvents` | function | Record and assert event emissions (§5) |
| `captureLogs` | function | Capture JSON log lines (§5) |
| `waitFor` | function | Poll a condition until met or timed out (§6) |
| `fakeDatabase` | function | Stubbed `Database` recording `{ sql, bindings }` (§6) |
| `spyDatabase` | function | Delegating `Database` spy recording `{ sql, bindings }` (§6) |
| `runIsolated` | function | Spawn an isolated Node process with heap/timeout bounds (§6) |
| `TestApp`, `TestAppOptions`, `TestClient`, `CookieTestClient`, `TestResponse`, `TestRequestOptions`, `PostFormOptions`, `TestListenOptions`, `TestListener`, `MultipartInput`, `MultipartFileInput`, `ResponseLike`, `SameResponseOptions`, `ReadStreamOptions`, `WaitForOptions`, `FakeDatabase`, `FakeDatabaseOptions`, `SpyDatabase`, `RecordedQuery`, `RunIsolatedOptions`, `IsolatedRunResult`, `FakeTime`, `FakeTimeOptions`, `HookRecorder`, `EventsFake`, `LogCapture`, `LogRecord` | types | From `contracts.ts` and helper modules |

## Public entry point

`packages/testing/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/testing`: `createTestApp`, an in-process HTTP test client, fake time on
 * `node:test` mock timers, an events fake, hook recording, and test helpers. Importing it has no side effects.
 */
export type * from './contracts.ts'

export { createTestApp } from './app.ts'
export { createTestClient } from './client.ts'
export { captureLogs } from './logs.ts'
export { recordHooks } from './hooks.ts'
export { fakeEvents } from './events.ts'
export { fakeTime } from './time.ts'
export { tempDir } from './temp.ts'
export { expectGolden } from './golden.ts'
export type { GoldenOptions } from './golden.ts'
export { fakeHttpServer } from './http.ts'
export type { FakeHttpServer, RecordedRequest } from './http.ts'
export { assertSameResponse } from './response.ts'
export type { ResponseLike, SameResponseOptions } from './response.ts'
export { waitFor } from './wait.ts'
export type { WaitForOptions } from './wait.ts'
export { fakeDatabase, spyDatabase } from './database.ts'
export type { FakeDatabase, FakeDatabaseOptions, RecordedQuery, SpyDatabase } from './database.ts'
export { readStreamUntil } from './stream.ts'
export type { ReadStreamOptions } from './stream.ts'
export { runIsolated } from './isolated.ts'
export type { IsolatedRunResult, RunIsolatedOptions } from './isolated.ts'
```
