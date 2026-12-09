/**
 * Locked public contracts of `@factoria-js/http` (design §7).
 * Changing an exported type here changes the driver contract and needs an ADR.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import type { HttpContext, Lazy, ProblemDetails, StandardSchemaV1 } from '@factoria-js/core'

// ─────────────────────────────────────────────────────────────────────────────
// Driver contract
// ─────────────────────────────────────────────────────────────────────────────

export interface ListenOptions {
  readonly host: string
  readonly port: number
  /** Passed to the driver's server; forwarded to `node:http` options where they exist. */
  readonly requestTimeout: number
  readonly headersTimeout: number
  readonly keepAliveTimeout: number
}

export interface HttpDriver<Native = unknown> {
  readonly name: string
  /** `http.Server` | `https.Server` | `http2.Http2SecureServer` for the node driver; `undefined` before listen. */
  readonly native: Native | undefined
  listen(kernel: HttpKernel, options: ListenOptions): Promise<AddressInfo>
  /** Stop accepting connections, close idle ones, wait for in-flight ones up to `timeout`, then force-close. */
  close(options?: { readonly timeout?: number }): Promise<void>
  /** Required: bodies are streamed without buffering. */
  readonly streaming: true
  /** Forward WebSocket upgrade requests to `kernel.handleUpgrade`. */
  upgrade?(kernel: HttpKernel): void
}

export interface FetchOptions {
  /** Aborts the request (client disconnect). */
  readonly signal?: AbortSignal
  /** Remote address used for logging and trusted-proxy decisions. */
  readonly remoteAddress?: string
}

export interface HttpKernel {
  /** For Node-based drivers. Never rejects: errors become Problem Details responses. */
  handleNode(req: IncomingMessage, res: ServerResponse): Promise<void>
  /** For Fetch API drivers and tests. Never rejects. */
  fetch(request: Request, options?: FetchOptions): Promise<Response>
  /** For WebSocket upgrades; emits `http:upgrade`. Without a listener the socket gets 426 and is destroyed. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
  /** Requests currently being handled. */
  readonly inFlight: number
  /** Resolves when `inFlight` reaches 0, or after `timeout` ms (returns false then). */
  drain(timeout: number): Promise<boolean>
  /** After this, new requests get 503 with `Connection: close`. */
  stopAccepting(): void
}

// ─────────────────────────────────────────────────────────────────────────────
// Server config
// ─────────────────────────────────────────────────────────────────────────────

export interface SecurityHeadersOptions {
  /** `false` disables. Default `max-age=31536000; includeSubDomains`. Sent only over HTTPS or when `trustProxy` reports https. */
  readonly hsts?: string | false
  /** `false` disables. Default `default-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'`. */
  readonly contentSecurityPolicy?: string | false
  /** Default `DENY`. */
  readonly frameOptions?: 'DENY' | 'SAMEORIGIN' | false
  /** Default `no-referrer`. */
  readonly referrerPolicy?: string | false
}

export interface ServerConfig {
  /** Default `node()`. */
  readonly driver?: HttpDriver
  /** Default `0.0.0.0`. */
  readonly host?: string
  /** Default 3333. */
  readonly port?: number
  /** Handler timeout in ms; aborts `ctx.signal` and returns 503 (FCT_E044). Default 30000. */
  readonly requestTimeout?: number
  /** How `requestTimeout` and route timeouts apply to streamed bodies; see {@link TimeoutMode}. Default `'total'`. */
  readonly timeoutMode?: TimeoutMode
  /** Default 10000. */
  readonly headersTimeout?: number
  /** Default 5000. */
  readonly keepAliveTimeout?: number
  /** Max body bytes for JSON, form and text bodies. Default 1_048_576. */
  readonly bodyLimit?: number
  readonly securityHeaders?: SecurityHeadersOptions
  /**
   * Request header prefixes stripped before routing (CVE-2025-29927 lesson).
   * Default `['x-factoria-']`. `x-middleware-subrequest` is always stripped.
   */
  readonly internalHeaderPrefixes?: readonly string[]
  /** Trust `X-Forwarded-*` from these proxy addresses. Default none. */
  readonly trustProxy?: readonly string[] | boolean
  /**
   * Host names the kernel answers for. Off unless set. A request whose host name (Host or `:authority`, without the port,
   * brackets or trailing dot; case-insensitive) is not listed gets `400` (`FCT_E047`) before routing. An entry starting
   * with `.` matches that domain and its subdomains. Use it behind a proxy that does not validate Host, and in development
   * against DNS rebinding.
   */
  readonly allowedHosts?: readonly string[]
  /** Route files to load: `() => import('#routes/api.ts')`, each exporting `defineRoutes(...)`. */
  readonly routes?: readonly Lazy<RouteFile>[]
  /** Global middleware, in order (design §11 `start/kernel.ts`). */
  readonly middleware?: readonly MiddlewareRef[]
  /** Response compression. `false` disables it. On by default. */
  readonly compression?: CompressionOptions | false
  /**
   * Reshapes every error answer (after the 5xx log line, before the debug page). Return a `Response` to
   * replace it, a `ProblemDetails` to send that body as Problem Details (FCT_E041 keeps its `allow` header),
   * or `undefined` for the default. A throwing formatter is logged and the default is used.
   */
  readonly errorFormat?: ErrorFormat
  /**
   * Which API version a request asks for. Off unless set. Versions are read from the first place that carries one,
   * in this order: `query`, `header`, `mediaTypeParam`, then the first path segment when `path` is true. A request
   * with none falls back to `default`. A version the routes do not serve is 400 (FCT_E147).
   */
  readonly apiVersioning?: ApiVersioningOptions
  /**
   * Scheduled-maintenance mode (`fct down` / `fct up`). Off unless the app turns it on by running `fct down`.
   * While down, requests get 503 (FCT_E146) except the allowed IPs, the bypass secret, and routes marked `meta: { maintenance: 'allow' }`.
   */
  readonly maintenance?: MaintenanceOptions
  /** Content-Security-Policy reporting. Off unless set. See `CspReportOptions`. */
  readonly cspReport?: CspReportOptions
}

/** The `apiVersioning` option of `ServerConfig`. */
export interface ApiVersioningOptions {
  /** Request header that carries the version. Default `API-Version`. */
  readonly header?: string
  /** Query parameter that carries the version. Default: none. */
  readonly query?: string
  /** Media-type parameter of `Accept`, e.g. `version` in `application/json; version=2`. Default: none. */
  readonly mediaTypeParam?: string
  /** Read the version from a leading `v<digits>` path segment (`/v2/users`). The segment is removed before routing, so routes are written without it. Default false. */
  readonly path?: boolean
  /** Version used when a request names none. Default: none, so such a request is served by the unversioned route. */
  readonly default?: string
  /** Versions the app serves. Default: every version a route declares. A route with a version outside this list is a boot error. */
  readonly supported?: readonly string[]
  /**
   * Versions that still work but are deprecated. Each entry adds headers to its responses: `deprecatedAt` (an ISO
   * date or HTTP-date) gives `Deprecation: @<unix seconds>` (RFC 9745), `sunset` gives `Sunset` (RFC 8594), and
   * `link` gives `Link: <url>; rel="deprecation"`. `Deprecation` is sent only when `deprecatedAt` is given.
   */
  readonly deprecated?: Readonly<Record<string, { readonly deprecatedAt?: string; readonly sunset?: string; readonly link?: string }>>
}

/** The `maintenance` option of `ServerConfig`. The state file is written by `fct down` and read per request. */
export interface MaintenanceOptions {
  /** Path of the state file. Default `<rootDir>/storage/framework/maintenance.json`. */
  readonly file?: string
  /** Whether a request from one of these addresses goes through while down. Compared with `ctx.clientIp`. */
  readonly allowIps?: readonly string[]
  /** Health routes that keep answering while down. Default `/health/live` and `/health/ready`. */
  readonly healthPaths?: readonly string[]
}

/** The `cspReport` option of `ServerConfig`. */
export interface CspReportOptions {
  /** Path of the report endpoint. Default `/_csp-report`. */
  readonly path?: string
  /** Called with each report. Default: log a warn line with the blocked URI and directive, no other data. */
  readonly onReport?: (report: Readonly<Record<string, unknown>>, ctx: HttpContext) => void
}

/** The `errorFormat` option of `ServerConfig`: reshapes an error answer. See that field for the rules. */
export type ErrorFormat = (
  problem: ProblemDetails,
  error: unknown,
  ctx: HttpContext,
) => Response | ProblemDetails | undefined | Promise<Response | ProblemDetails | undefined>

export type CompressionEncoding = 'zstd' | 'br' | 'gzip'

export interface CompressionOptions {
  /** Encodings offered, in server preference order. Default `['zstd', 'br', 'gzip']`. */
  readonly encodings?: readonly CompressionEncoding[]
  /** Bodies with a known `Content-Length` below this many bytes are sent as is. Default 1024. */
  readonly threshold?: number
}

/** Resolved values with defaults applied. */
export type ResolvedServerConfig = Required<Omit<ServerConfig, 'securityHeaders' | 'trustProxy' | 'allowedHosts' | 'compression' | 'errorFormat' | 'apiVersioning' | 'maintenance' | 'cspReport'>> & {
  readonly securityHeaders: Required<SecurityHeadersOptions>
  readonly trustProxy: readonly string[] | boolean
  readonly allowedHosts: readonly string[] | undefined
  readonly compression: Required<CompressionOptions> | false
  readonly errorFormat: ErrorFormat | undefined
  readonly apiVersioning: ApiVersioningOptions | undefined
  readonly maintenance: MaintenanceOptions | undefined
  readonly cspReport: CspReportOptions | undefined
}

// ─────────────────────────────────────────────────────────────────────────────
// Tracing: the context object published on `factoria:http.request`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * OpenTelemetry semantic-convention attributes for the server span. An APM subscriber reads
 * `context.span` on `tracing:factoria:http.request:asyncEnd` (or `end`) and needs no Factoria import.
 */
export interface HttpSpanInfo {
  /** `{method} {http.route}` once a route matched (`GET /users/:id`), otherwise just `{method}`. Never the raw path. */
  name: string
  readonly kind: 'server'
  attributes: {
    'http.request.method': string
    /** The route pattern; absent when no route matched. */
    'http.route'?: string
    'url.path': string
    'url.scheme': string
    'http.response.status_code'?: number
    /** Set for 5xx only, e.g. `'500'`; 4xx and cancellations are not errors. */
    'error.type'?: string
  }
  /** `'error'` for 5xx, `'unset'` otherwise (4xx and client cancellation are not errors). */
  status: 'unset' | 'error'
}

/** The object passed to `tracePromise` for `factoria:http.request`. */
export interface HttpRequestTraceContext {
  readonly request: Request
  readonly ctx: HttpContext
  readonly span: HttpSpanInfo
}

// ─────────────────────────────────────────────────────────────────────────────
// Path patterns and typed params
// ─────────────────────────────────────────────────────────────────────────────

type Simplify<T> = { [K in keyof T]: T[K] } & {}

type SegmentParams<S extends string> = S extends `:${infer Name}?`
  ? { readonly [K in Name]?: string }
  : S extends `:${infer Name}`
    ? { readonly [K in Name]: string }
    : S extends `*${infer Name}`
      ? { readonly [K in Name extends '' ? 'wildcard' : Name]: string }
      : {}

type SplitParams<P extends string> = P extends `${infer Head}/${infer Tail}` ? SegmentParams<Head> & SplitParams<Tail> : SegmentParams<P>

/**
 * Params derived from a pattern. Allowed segments: literals, `:name`, `:name?`, and a final `*` or `*name`.
 * Free-form regex is rejected at boot (FCT_E045).
 */
export type PathParams<P extends string> = Simplify<SplitParams<P>>

// ─────────────────────────────────────────────────────────────────────────────
// Handlers, responses, schemas
// ─────────────────────────────────────────────────────────────────────────────

export interface RouteSchemas {
  readonly params?: StandardSchemaV1
  readonly query?: StandardSchemaV1
  readonly body?: StandardSchemaV1
  /** Output is what is sent: fields not in the schema are dropped. */
  readonly response?: StandardSchemaV1
}

type OutputOr<S, Fallback> = S extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<S> : Fallback
type InputOr<S, Fallback> = S extends StandardSchemaV1 ? StandardSchemaV1.InferInput<S> : Fallback

export type QueryValues = Readonly<Record<string, string | string[]>>

export interface ResponseHelpers {
  /** Headers merged into the final response (handler-set values win over defaults). */
  readonly headers: Headers
  json(data: unknown, init?: ResponseInit): Response
  text(body: string, init?: ResponseInit): Response
  /** 201, optional `Location`. */
  created(data?: unknown, location?: string): Response
  /** 204. */
  noContent(): Response
  /**
   * Default 302. Only paths starting with a single `/`, or absolute `http(s)://` URLs; anything else
   * (`//host`, `/\host`, backslashes, `https:host`) throws a 400 `FCT_E047` "Unsafe redirect target".
   *
   * Warning: an absolute URL is accepted as is. When it comes from user input (a `?next=` parameter),
   * the caller must check it against an allow-list of hosts first, or the route is an open redirect.
   */
  redirect(location: string, status?: 301 | 302 | 303 | 307 | 308): Response
  /** Streams without buffering; never compressed when `contentType` is `text/event-stream`. */
  stream(body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>, init?: ResponseInit & { readonly contentType?: string }): Response
  problem(problem: ProblemDetails, init?: ResponseInit): Response
}

/** What a handler receives: the HTTP context with params, query and body narrowed per route. */
export type HandlerContext<P extends string, S extends RouteSchemas> = Omit<HttpContext, 'params' | 'query' | 'body'> & {
  /** Prefix params of a controller are present at runtime; only the route's own pattern is typed. */
  readonly params: OutputOr<S['params'], PathParams<P>>
  readonly query: OutputOr<S['query'], QueryValues>
  readonly body: OutputOr<S['body'], undefined>
  readonly response: ResponseHelpers
}

/**
 * Return a `Response`, a string (text/plain), `undefined` (204), or JSON-serializable data.
 * With a `response` schema, data must match the schema input; extra fields are stripped.
 */
export type HandlerReturn<S extends RouteSchemas> = Response | (S['response'] extends StandardSchemaV1 ? InputOr<S['response'], unknown> : unknown)

export type Handler<P extends string, S extends RouteSchemas> = (ctx: HandlerContext<P, S>) => HandlerReturn<S> | Promise<HandlerReturn<S>>

// ─────────────────────────────────────────────────────────────────────────────
// Middleware. Middleware that adds to `ctx` augments `HttpContext`
// in `@factoria-js/core` so the addition is typed everywhere (e.g. `ctx.auth.user`).
// ─────────────────────────────────────────────────────────────────────────────

export type Next = () => Promise<Response>

export type Middleware = (ctx: HttpContext, next: Next) => Response | Promise<Response>

/** A middleware function, or the name given to `extend.middleware(name, …)`. */
export type MiddlewareRef = Middleware | string

// ─────────────────────────────────────────────────────────────────────────────
// Routes and controllers
// ─────────────────────────────────────────────────────────────────────────────

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'

/** An extra path registered for a route, optionally with its own deprecation settings. */
export type RouteAlias = string | { readonly path: string; readonly deprecated?: RouteDeprecation }

/**
 * `'total'`: the timeout bounds the handler until it returns its response. `'idle'`: the same bound
 * applies until the response is returned, then a streamed body may run for as long as it keeps sending;
 * the request is aborted (`ctx.signal`, FCT_E044) only when no chunk arrives for the timeout. Use
 * `'idle'` for long model or SSE streams.
 */
export type TimeoutMode = 'total' | 'idle'

export interface RouteOptions extends RouteSchemas {
  /** Overrides the automatic `controller.key` name. */
  readonly name?: string
  readonly use?: readonly MiddlewareRef[]
  /** Per-route body limit in bytes. */
  readonly bodyLimit?: number
  /** Per-route handler timeout in ms. */
  readonly timeout?: number
  /** Per-route {@link TimeoutMode}; wins over the group's and `ServerConfig.timeoutMode`. */
  readonly timeoutMode?: TimeoutMode
  /**
   * Marks the route deprecated (RFC 9745 / RFC 8594): every response carries
   * `Deprecation: @<at>`, `Sunset: <HTTP date>` and `Link: <link>; rel="deprecation"`. Boot fails
   * when `sunset` is before `at`.
   */
  readonly deprecated?: RouteDeprecation
  /** Per-route error formatter; wins over `GroupOptions.errorFormat` and `ServerConfig.errorFormat`. */
  readonly errorFormat?: ErrorFormat
  /**
   * Extra paths registered with the same handler, schemas, middleware, timeout, body limit and idempotency.
   * Each alias may carry its own `deprecated` setting; entries appear in `router.list()` with `alias: true`.
   */
  readonly aliases?: readonly RouteAlias[]
  /** Free-form data for middleware, readable as `ctx.route.meta`. Frozen at boot; an array is refused (FCT_E045). */
  readonly meta?: Readonly<Record<string, unknown>>
  /**
   * @experimental Replays the stored response for a repeated `Idempotency-Key`. Needs a
   * store: pass one, or register a `cache` binding (`@factoria-js/cache`). `true` uses a 24 h TTL.
   */
  readonly idempotent?: boolean | IdempotencyOptions
  /**
   * The API version this route serves (see `ServerConfig.apiVersioning`). Routes with the same method and path
   * may coexist only when every one of them has a distinct `version`; mixing versioned and unversioned routes
   * on one path is a duplicate error (FCT_E046).
   */
  readonly version?: string
}

export interface RouteDeprecation {
  /** When the route became deprecated. */
  readonly at: Date | Temporal.Instant | string
  /** When the route stops working. */
  readonly sunset?: Date | Temporal.Instant | string
  /** A page describing the replacement. */
  readonly link?: string
}

/** The two operations idempotency needs; `@factoria-js/cache` stores satisfy it. */
export interface IdempotencyStore {
  /** Stores `value` only when `key` is absent; true when stored. */
  add(key: string, value: unknown, ttlMs: number): Promise<boolean>
  get(key: string): Promise<unknown>
  put(key: string, value: unknown, ttlMs: number): Promise<void>
  forget(key: string): Promise<boolean>
}

export interface IdempotencyOptions {
  /** How long a key and its response are kept. Default 24 h. */
  readonly ttlMs?: number
  /** Require the header: a request without `Idempotency-Key` gets 400. Default false (runs normally). */
  readonly required?: boolean
  /** Default: the `cache` container binding. */
  readonly store?: IdempotencyStore
  /** Scopes keys, e.g. per user: `(ctx) => String(ctx.auth.user.id)`. Default: none. */
  readonly scope?: (ctx: HttpContext) => string
  /** Extracts the idempotency key from the request (for example from a form field). Default: the `Idempotency-Key` header. */
  readonly key?: (ctx: HttpContext) => string | undefined | Promise<string | undefined>
}

/** Produced by `get()`, `post()`, … Not yet mounted: a controller or router gives it a full path and name. */
export interface RouteDefinition<P extends string = string, S extends RouteSchemas = RouteSchemas> {
  readonly kind: 'route'
  readonly method: HttpMethod
  readonly path: P
  readonly options: RouteOptions & S
  readonly handler: Handler<P, S>
}

export interface RouteBuilder<M extends HttpMethod> {
  <const P extends string>(path: P, handler: Handler<P, {}>): RouteDefinition<P, {}> & { readonly method: M }
  <const P extends string, const S extends RouteOptions>(path: P, options: S, handler: Handler<P, S>): RouteDefinition<P, S> & { readonly method: M }
}

export interface ControllerOptions<R extends Readonly<Record<string, RouteDefinition<any, any>>>> {
  /** Default `/`. May contain params. */
  readonly prefix?: string
  readonly use?: readonly MiddlewareRef[]
  readonly routes: R
}

export interface Controller<N extends string = string, R extends Readonly<Record<string, RouteDefinition<any, any>>> = Readonly<Record<string, RouteDefinition<any, any>>>> {
  readonly kind: 'controller'
  readonly name: N
  readonly prefix: string
  readonly use: readonly MiddlewareRef[]
  readonly routes: R
}

/** Which plugins a route group enables for itself. Plugins must be registered with `scope: 'routes'`. */
export type GroupPluginRef = string | { readonly pluginName: string } | { readonly kind: 'plugin'; readonly name: string }

export interface GroupOptions {
  readonly prefix?: string
  readonly use?: readonly MiddlewareRef[]
  readonly plugins?: readonly GroupPluginRef[]
  /** Prefix for automatic names of plain router routes in this group. */
  readonly as?: string
  /** Handler timeout in ms for every route in the group, unless the route sets its own. Inner groups win. */
  readonly timeout?: number
  /** {@link TimeoutMode} for every route in the group, unless the route sets its own. Inner groups win. */
  readonly timeoutMode?: TimeoutMode
  /** Body limit in bytes for every route in the group, unless the route sets its own. Inner groups win. */
  readonly bodyLimit?: number
  /** Marks every route in the group deprecated, unless the route sets its own `deprecated`. Inner groups win. */
  readonly deprecated?: RouteDeprecation
  /** Error formatter for every route in the group, unless the route sets its own `errorFormat`. Inner groups win. */
  readonly errorFormat?: ErrorFormat
  /** API version for every route in the group, unless the route sets its own `version`. Inner groups win. */
  readonly version?: string
}

export interface Router {
  get<const P extends string>(path: P, handler: Handler<P, {}>): void
  get<const P extends string, const S extends RouteOptions>(path: P, options: S, handler: Handler<P, S>): void
  post<const P extends string>(path: P, handler: Handler<P, {}>): void
  post<const P extends string, const S extends RouteOptions>(path: P, options: S, handler: Handler<P, S>): void
  put<const P extends string>(path: P, handler: Handler<P, {}>): void
  put<const P extends string, const S extends RouteOptions>(path: P, options: S, handler: Handler<P, S>): void
  patch<const P extends string>(path: P, handler: Handler<P, {}>): void
  patch<const P extends string, const S extends RouteOptions>(path: P, options: S, handler: Handler<P, S>): void
  delete<const P extends string>(path: P, handler: Handler<P, {}>): void
  delete<const P extends string, const S extends RouteOptions>(path: P, options: S, handler: Handler<P, S>): void
  /** Registers a route for a dynamic HTTP method, with the same validation as `get()`, `post()`, … */
  on<const P extends string>(method: HttpMethod, path: P, handler: Handler<P, {}>): void
  on<const P extends string, const S extends RouteOptions>(method: HttpMethod, path: P, options: S, handler: Handler<P, S>): void
  /** Mount a route definition built with `get()`, `post()`, … */
  add(route: RouteDefinition<any, any>): void
  controller(controller: Controller): void
  group(options: GroupOptions, register: (router: Router) => void): void
  /** Every mounted route; validates patterns and duplicates (FCT_E045, FCT_E046). */
  list(): readonly RouteEntry[]
  /**
   * The URL of a named route: `router.url('users.show', { id: 7 }, { query: { tab: 'posts' } })` → `/users/7?tab=posts`.
   * Params are percent-encoded. An unknown name or a missing param raises FCT_E167.
   */
  url(name: string, params?: Readonly<Record<string, string | number | undefined>>, options?: UrlOptions): string
}

import type { UrlOptions } from './url.ts'

export type { UrlOptions }

/** A mounted route, as shown by `fct route:list`. */
export interface RouteEntry {
  /** `controller.key`, the `name` option, or `undefined` for anonymous router routes. */
  readonly name: string | undefined
  readonly method: HttpMethod
  /** Full pattern including controller and group prefixes, e.g. `/users/:id`. */
  readonly pattern: string
  /** Param names in pattern order; an optional `:id?` is listed as `id?`, a wildcard `*` as `wildcard`. */
  readonly params: readonly string[]
  readonly middleware: readonly string[]
  readonly plugins: readonly string[]
  readonly hasSchemas: { readonly params: boolean; readonly query: boolean; readonly body: boolean; readonly response: boolean }
  /** True when this entry was registered via `RouteOptions.aliases`. */
  readonly alias?: boolean
}

/** Default export of a route file. */
export interface RouteFile {
  readonly kind: 'routes'
  register(router: Router): void
}

// ─────────────────────────────────────────────────────────────────────────────
// Route codegen: `fct route:types` writes `.factoria/types/routes.d.ts`:
//   declare module '@factoria-js/http' { interface RouteRegistry { 'users.show': { id: string } } }
// ─────────────────────────────────────────────────────────────────────────────

export interface RouteRegistry {}

export type RouteName = [keyof RouteRegistry] extends [never] ? string : keyof RouteRegistry & string

export type RouteParamsArg<N extends string> = N extends keyof RouteRegistry
  ? {} extends RouteRegistry[N]
    ? [params?: RouteRegistry[N] & { readonly [key: string]: string | number | undefined }]
    : [params: RouteRegistry[N] & { readonly [key: string]: string | number | undefined }]
  : [params?: Readonly<Record<string, string | number>>]

// ─────────────────────────────────────────────────────────────────────────────
// Validator adapters (extend.validator): non-Standard-Schema libraries plug in here.
// ─────────────────────────────────────────────────────────────────────────────

export interface ValidatorAdapter {
  /** True when this adapter handles `schema`. */
  accepts(schema: unknown): boolean
  toStandard(schema: unknown): StandardSchemaV1
}

// ─────────────────────────────────────────────────────────────────────────────
// Core augmentation: hooks, intercept results, extension points, container bindings.
// ─────────────────────────────────────────────────────────────────────────────

declare module '@factoria-js/core' {
  interface Hooks {
    /** intercept: return a Response to short-circuit before routing. */
    'http:request': [ctx: HttpContext]
    'http:routeMatched': [ctx: HttpContext]
    /** intercept: return a Response to skip the handler (e.g. cached response). */
    'http:beforeHandler': [ctx: HttpContext]
    /** filter: the final Response may be replaced. */
    'http:response': [response: Response, ctx: HttpContext]
    'http:error': [error: unknown, ctx: HttpContext]
    'http:upgrade': [req: IncomingMessage, socket: Duplex, head: Buffer]
  }
  interface HookResults {
    'http:request': Response
    'http:beforeHandler': Response
  }
  interface ExtensionPoints {
    middleware: [name: string, middleware: Lazy<Middleware>]
    router: [register: (router: Router) => void]
    validator: [adapter: ValidatorAdapter]
    httpDriver: [name: string, factory: (options: unknown) => HttpDriver]
  }
  interface ContainerBindings {
    'http.router': Router
    'http.kernel': HttpKernel
    'http.config': ResolvedServerConfig
  }
}

/** Options of `requestLog()`. */
export interface RequestLogOptions {
  /** Paths that are not logged. Default: the `@factoria-js/health` liveness and readiness paths. */
  readonly skipPaths?: readonly string[]
}
