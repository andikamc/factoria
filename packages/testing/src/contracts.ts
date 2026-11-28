/**
 * Locked public contracts of `@factoria-js/testing` (design §5, §13).
 *
 * v1.0 slice: `createTestApp`, an in-process HTTP test client, fake time on `node:test`
 * `mock.timers`, an events fake, and hook recording. Database transactions, Testcontainers
 * and the mail/queue/storage fakes arrive with the packages they fake (Phases 3, 6).
 */
import type {
  Application,
  CreateAppOptions,
  EventName,
  Events,
  HookArgs,
  HookName,
  Logger,
  LogLevel,
  PluginEntry,
} from '@factoria-js/core'
import type { HttpKernel, Router, ServerConfig } from '@factoria-js/http'

/** The `headers` argument of `new Headers()` (the DOM `HeadersInit` alias is not in `lib: esnext`). */
export type HeadersInput = ConstructorParameters<typeof Headers>[0]
/** The `body` field of `RequestInit`. */
export type BodyInput = NonNullable<RequestInit['body']>
// ─────────────────────────────────────────────────────────────────────────────
// Logs
// ─────────────────────────────────────────────────────────────────────────────

/** One parsed JSON log line. */
export type LogRecord = Readonly<Record<string, unknown>> & { readonly level: LogLevel; readonly msg: string }

export interface LogCapture {
  /** Every line written so far, parsed. */
  readonly records: readonly LogRecord[]
  /** The logger that writes into `records`. */
  readonly logger: Logger
  /** Records at `level`, optionally only those whose `msg` contains `text`. */
  find(level: LogLevel, text?: string): readonly LogRecord[]
  /**
   * Resolves with the first record matching `find(level, text)`, now or once one is logged. Rejects with an
   * `Error` after `timeoutMs` (default 2000). `clear()` leaves pending waits alone.
   */
  waitFor(level: LogLevel, text?: string, options?: { readonly timeoutMs?: number }): Promise<LogRecord>
  clear(): void
}

// ─────────────────────────────────────────────────────────────────────────────
// Hooks
// ─────────────────────────────────────────────────────────────────────────────

/** Arguments of every `on` emission of `name` since recording started. */
export interface HookRecorder {
  calls<K extends HookName>(name: K): readonly HookArgs<K>[]
  count(name: HookName): number
  clear(): void
}

// ─────────────────────────────────────────────────────────────────────────────
// Events fake
// ─────────────────────────────────────────────────────────────────────────────

export interface EventsFake {
  /** Payloads emitted for `event`, in order. Listeners still run unless `swallow` was set. */
  emitted<K extends EventName>(event: K): readonly Events[K][]
  /** Throws an `AssertionError` naming the event when it was not emitted (or not with a matching payload). */
  assertEmitted<K extends EventName>(event: K, match?: (payload: Events[K]) => boolean): void
  assertNotEmitted(event: EventName): void
  clear(): void
}

// ─────────────────────────────────────────────────────────────────────────────
// Fake time (#32)
// ─────────────────────────────────────────────────────────────────────────────

/** The `node:test` context's `mock.timers`, or the global `mock.timers`. */
export interface MockTimersLike {
  enable(options?: { readonly apis?: readonly string[]; readonly now?: number | Date }): void
  tick(milliseconds?: number): void
  setTime(milliseconds: number): void
  runAll(): void
  reset(): void
}

export interface FakeTimeOptions {
  /** Defaults to `2026-01-01T00:00:00.000Z`, so tests never depend on the real clock. */
  readonly now?: Date | number | string
  /** Defaults to `setTimeout`, `setInterval`, `setImmediate`, `Date`. */
  readonly apis?: readonly ('setTimeout' | 'setInterval' | 'setImmediate' | 'Date' | 'scheduler.wait')[]
  /** Defaults to the global `mock` from `node:test`; pass `t.mock` to tie the fake to one test. */
  readonly mock?: { readonly timers: MockTimersLike }
}

export interface FakeTime extends Disposable {
  /** Current fake time. */
  now(): Date
  /** Advance by milliseconds or a duration string: `'500ms'`, `'30s'`, `'15m'`, `'2h'`, `'1d'`. Runs due timers. */
  advance(by: number | string): void
  /** Jump to an absolute time without running timers in between. */
  set(to: Date | number | string): void
  /** Run every pending timer. */
  runAll(): void
  /** Restore the real timers and clock. Also runs on `using` disposal. */
  restore(): void
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP test client
// ─────────────────────────────────────────────────────────────────────────────

/** A file part for a `multipart/form-data` test request. */
export interface MultipartFileInput {
  /** Form field name. Default `'file'`. */
  readonly field?: string
  /** Uploaded file name. */
  readonly name: string
  /** File content as bytes or a UTF-8 string. */
  readonly bytes: Uint8Array | string
  /** MIME content type. Default `'application/octet-stream'`. */
  readonly type?: string
}

/** Fields and files sent as a `multipart/form-data` `FormData` body. */
export interface MultipartInput {
  readonly fields?: Readonly<Record<string, string>>
  readonly files?: readonly MultipartFileInput[]
}

/** Options for `CookieTestClient.postForm()`. */
export interface PostFormOptions extends Omit<TestRequestOptions, 'json' | 'form' | 'multipart' | 'body'> {
  /**
   * CSRF token string, or `{ from }` to GET that path first and read the hidden `_csrf` input
   * (or `{ from, field }` for a different hidden input name).
   */
  readonly csrf?: string | { readonly from: string; readonly field?: string }
}

export interface TestRequestOptions {
  readonly headers?: HeadersInput
  readonly query?: Readonly<Record<string, string | number | boolean | readonly (string | number)[]>>
  /** Sent as JSON with `content-type: application/json`. */
  readonly json?: unknown
  /** Sent as `application/x-www-form-urlencoded`. */
  readonly form?: Readonly<Record<string, string>>
  /** Sent as `multipart/form-data` using a real `FormData` body. */
  readonly multipart?: MultipartInput
  /** Raw body; set `content-type` yourself. */
  readonly body?: BodyInput
  readonly signal?: AbortSignal
  /**
   * The client address the kernel sees (`ctx.clientIp`, trusted-proxy checks), as if the request came
   * from that socket peer. Default: none, like an in-process request.
   */
  readonly remoteAddress?: string
}

/** A response with its body already read, so assertions are synchronous. */
export interface TestResponse {
  readonly status: number
  readonly headers: Headers
  readonly text: string
  /** `JSON.parse(text)`; `undefined` when the body is empty. Throws when the body is not JSON. */
  json<T = unknown>(): T
  /** The response as sent by the kernel (body already consumed). */
  readonly raw: Response
  /** Throws an `AssertionError` with the status and body when `status` differs. */
  assertStatus(status: number): this
  /** Asserts `application/problem+json` with the given status and, when given, `FCT_E*` code. */
  assertProblem(status: number, code?: string): this
  assertHeader(name: string, value?: string | RegExp): this
  /** Deep-strict subset match of the JSON body. */
  assertJson(expected: unknown): this
}

export interface TestClient {
  get(path: string, options?: TestRequestOptions): Promise<TestResponse>
  post(path: string, options?: TestRequestOptions): Promise<TestResponse>
  put(path: string, options?: TestRequestOptions): Promise<TestResponse>
  patch(path: string, options?: TestRequestOptions): Promise<TestResponse>
  delete(path: string, options?: TestRequestOptions): Promise<TestResponse>
  request(method: string, path: string, options?: TestRequestOptions): Promise<TestResponse>
  /**
   * Sends a GET and resolves the kernel's `Response` without reading its body, so a test can read a stream
   * (server-sent events) chunk by chunk. The test must read or cancel the body; an open body keeps the request open.
   */
  stream(path: string, options?: TestRequestOptions): Promise<Response>
  /** Default headers for every later request from this client (e.g. an auth token). */
  withHeaders(headers: HeadersInput): TestClient
  /**
   * A client on a new, empty cookie jar that keeps this client's default headers. It stores every `Set-Cookie`
   * name=value from its responses, deletes a cookie on `Max-Age` ≤ 0 or an `Expires` in the past, and sends the
   * stored cookies as a `Cookie` header; an explicit `Cookie` header wins. `Path`, `Domain` and `Secure` are ignored.
   */
  withCookies(): CookieTestClient
}

export interface ActingAsOptions {
  /** Named auth guard to sign in through. Defaults to the auth plugin's default guard. */
  readonly guard?: string
}

/** Internal bridge from a createTestApp cookie client to its test-only actingAs route. */
export type ActingAsHandler = (
  user: unknown,
  options: ActingAsOptions | undefined,
  post: (path: string, header: string, token: string) => Promise<TestResponse>,
) => Promise<void>

/** A `TestClient` with a cookie jar, from `withCookies()`. */
export interface CookieTestClient extends TestClient {
  /** A snapshot of the cookies currently stored, name → value. */
  cookies(): Readonly<Record<string, string>>
  /** Default headers for every later request; the same cookie jar. */
  withHeaders(headers: HeadersInput): CookieTestClient
  /**
   * Signs in through the configured session guard using a private one-time test token. Requires `@factoria-js/auth`
   * and `@factoria-js/session` on the `createTestApp()` app; the token guard does not support login.
   */
  actingAs(user: unknown, options?: ActingAsOptions): Promise<void>
  /**
   * Sends a GET request to `path` and extracts the value of `<input type="hidden" name="<field>">`
   * (default `'_csrf'`). Throws a clear error when the hidden input is absent.
   */
  csrfFrom(path: string, field?: string): Promise<string>
  /**
   * Sends a `POST` request with an `application/x-www-form-urlencoded` body, optionally attaching
   * a CSRF token directly or fetching it first via `{ from }` using `csrfFrom()`.
   */
  postForm(path: string, form: Readonly<Record<string, string>>, options?: PostFormOptions): Promise<TestResponse>
}

// ─────────────────────────────────────────────────────────────────────────────
// createTestApp
// ─────────────────────────────────────────────────────────────────────────────

/** Options for `testApp.listen()`. */
export interface TestListenOptions {
  /** Bind address. Default `'127.0.0.1'`. */
  readonly host?: string
}

/** A real TCP listener started by `testApp.listen()`. */
export interface TestListener extends AsyncDisposable {
  /** Base URL of the bound socket, e.g. `http://127.0.0.1:54321`. */
  readonly url: string
  /** Stops the listener and waits for connections to close. Idempotent; also called by `testApp.close()`. */
  close(): Promise<void>
}

export interface TestAppOptions extends Omit<CreateAppOptions, 'loggerInstance'> {
  /** Plugins to install, exactly as in `factoria.config.ts`: a list, or a function of the validated env. */
  readonly plugins?: CreateAppOptions['plugins']
  /**
   * Replacements keyed by plugin name, applied after resolving `plugins` (array or env function).
   * Throws when a key does not match any resolved plugin name.
   */
  readonly replacePlugins?: Readonly<Record<string, PluginEntry>>
  /** Routes for the in-process HTTP kernel; added to the `http.router` binding before the kernel is built. */
  readonly routes?: (router: Router) => void
  /** Server config for the kernel. Defaults to the `http()` plugin config when the plugin is installed. */
  readonly server?: ServerConfig
  /** Run `register → boot → start → ready`. Default true; false stops after `register`. */
  readonly start?: boolean
  /** Minimum level captured by `logs`. Default `debug`. */
  readonly logLevel?: LogLevel | 'silent'
  /**
   * Runs after the app has started and before `createTestApp` resolves, for example to run database migrations.
   * When it throws, the app is shut down and the error is rethrown.
   */
  readonly setup?: (app: Application) => void | Promise<void>
}

export interface TestApp extends AsyncDisposable {
  readonly app: Application
  readonly logs: LogCapture
  /** Recording of every hook emission since the app was created. */
  readonly hooks: HookRecorder
  /** Records `app.events` emissions. */
  readonly events: EventsFake
  /** In-process client on `kernel.fetch`; created on first use. Needs `@factoria-js/http` installed. */
  readonly http: TestClient
  /** The kernel behind `http`; created on first use. */
  kernel(): Promise<HttpKernel>
  /** Starts a real HTTP server on a random port for code that needs a live URL. Also closed by `close()`. */
  listen(options?: TestListenOptions): Promise<TestListener>
  /** `container.swap` scoped to this test app; undone by `close()`. */
  swap: Application['container']['swap']
  /** Fire a hook as the framework would (listeners run, results discarded). */
  emit<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<void>
  /** Shut the app down; returns the shutdown result. Idempotent. Also runs on `await using`. */
  close(): ReturnType<Application['shutdown']>
}
