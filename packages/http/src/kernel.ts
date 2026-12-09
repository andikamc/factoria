import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  FactoriaError,
  TRACING_CHANNELS,
  createRequestContext,
  disposeRequestContext,
  isFactoriaError,
  markRequestBound,
  runWithContext,
  toProblemDetails,
  traceAsync,
} from '@factoria-js/core'
import type { AppContext, HookEmitter, HttpContext, Lazy, ProblemDetails, RouteInfo, StandardSchemaV1, ValidationIssue } from '@factoria-js/core'
import { randomToken } from '@factoria-js/support/crypto'
import { isIPv6 } from 'node:net'
import { capRequestBody, parseBody, checkContentLength, searchParamsToRecord } from './body.ts'
import type {
  ErrorFormat,
  FetchOptions,
  SecurityHeadersOptions,
  HandlerContext,
  HttpKernel,
  HttpRequestTraceContext,
  HttpSpanInfo,
  Middleware,
  MiddlewareRef,
  ResolvedServerConfig,
  ResponseHelpers,
  RouteFile,
  RouteSchemas,
  Router,
  ServerConfig,
  IdempotencyStore,
  TimeoutMode,
} from './contracts.ts'
import { compressResponse, negotiateEncoding, resolveCompression } from './compression.ts'
import { node } from './driver.ts'
import { applyHeaders, deprecationHeaders, resolveIdempotency, runIdempotent } from './route-extras.ts'
import type { ResolvedIdempotency } from './route-extras.ts'
import { SERVER_DEFAULTS, clientAddress, finalizeResponse, isInternalHeader, isSecureRequest, isValidRequestId, resolveSecurityHeaders, stripInternalRequestHeaders } from './headers.ts'
import { createRouteMatcher, splitPath } from './pattern.ts'
import type { MatchResult } from './pattern.ts'
import { createResponseHelpers, problemResponse, rawBodyOf, toResponse } from './response.ts'
import { prefersHtml, renderDevErrorPage } from './dev-error-page.ts'
import { createRouter, mountedRoutes } from './router.ts'
import type { MountedRoute } from './router.ts'
import { assertSupportedVersions, createVersionedMatcher, readRequestVersion, resolveVersioning, unsupportedVersion } from './versioning.ts'
import { MAINTENANCE_COOKIE, createMaintenanceGate, defaultMaintenanceFile, isMaintenanceExempt, maintenanceError, safeEqual } from './maintenance.ts'
import {
  CSP_REPORT_MAX_BYTES,
  applyNonce,
  createNonce,
  isCspReportType,
  logCspReport,
  parseCspReport,
  readCspReport,
  reportingDirectives,
  resolveCspReportPath,
  wantsNonce,
} from './csp.ts'
import { toStandardSchema, validatePart, validateResponse } from './validation.ts'
import type { InputPart } from './validation.ts'

const BOOT_PREFIX = '[@factoria-js/http]'

/** Keys of `HttpContext` plus `response`; `extend.context` may not redefine them. */
const RESERVED_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  'request', 'url', 'method', 'headers', 'params', 'query', 'body', 'signal', 'requestId', 'route', 'state', 'response',
])

/** Connection-specific headers that HTTP/2 forbids. */
const HTTP1_ONLY_HEADERS: ReadonlySet<string> = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection'])

/** The emitter the kernel fires `http:*` hooks through; typed by the augmentation in contracts.ts. */
type HttpHookEmitter = HookEmitter

const asHttpHooks = (emitter: HookEmitter): HttpHookEmitter => emitter

type MutableContext = { -readonly [K in keyof HttpContext]: HttpContext[K] } & { response: ResponseHelpers }

interface RouteRuntime extends MountedRoute {
  readonly info: RouteInfo
  readonly schemas: { readonly params?: StandardSchemaV1; readonly query?: StandardSchemaV1; readonly body?: StandardSchemaV1; readonly response?: StandardSchemaV1 }
  readonly timeout: number
  readonly timeoutMode: TimeoutMode
  readonly bodyLimit: number
  /** Deprecation headers, resolved at boot; empty when the route is not deprecated. */
  readonly deprecation: readonly (readonly [string, string])[]
  /** Per-route or group-inherited error formatter, or undefined to use `ServerConfig.errorFormat`. */
  readonly errorFormat: ErrorFormat | undefined
  /** Idempotency settings, or undefined. */
  readonly idempotency: ResolvedIdempotency | undefined
}

function positive(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new FactoriaError('FCT_E011', `Invalid server config: ${name} must be a positive number, got ${String(value)}.`)
  }
  return value
}

function timeoutModeOf(name: string, value: unknown): TimeoutMode {
  if (value !== 'total' && value !== 'idle') {
    throw new FactoriaError('FCT_E011', `Invalid server config: ${name} must be 'total' or 'idle', got ${JSON.stringify(value)}.`)
  }
  return value
}

/**
 * Re-arms the request timeout on every chunk of a streamed body, so `timeoutMode: 'idle'` aborts only a
 * stream that went quiet. The timer stops once the body ends, errors or is cancelled.
 */
function idleTimedBody(body: ReadableStream<Uint8Array>, signal: AbortSignal, rearm: () => void, stop: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // A source that ignores `ctx.signal` would otherwise keep the connection open after the idle timeout.
      signal.addEventListener('abort', () => {
        reader.cancel(signal.reason).catch(() => {})
        try {
          controller.error(signal.reason)
        } catch {
          // already closed
        }
      }, { once: true })
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          stop()
          controller.close()
          return
        }
        rearm()
        controller.enqueue(value)
      } catch (error) {
        stop()
        controller.error(error)
      }
    },
    async cancel(reason) {
      stop()
      await reader.cancel(reason)
    },
  })
}

function withBody(response: Response, body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** Each `allowedHosts` entry is a host name, an IP literal or a `.domain` suffix; anything else is a config error. */
function validateAllowedHosts(entries: readonly string[]): string[] {
  return entries.map((entry) => {
    const bare = typeof entry === 'string' ? entry.replace(/^\[|\]$/g, '') : ''
    const valid = bare !== '' && !/[/\s*]/.test(bare) && (!bare.includes(':') || isIPv6(bare))
    if (!valid) {
      throw new FactoriaError('FCT_E011', `Invalid server config: allowedHosts entry ${JSON.stringify(entry)} must be a host name, an IP address or a .domain without a path, space, "*" or port.`)
    }
    // Stored in the form hostName() gives a request: IPv6 compressed without brackets, lowercase, no trailing dot.
    if (isIPv6(bare)) return new URL(`http://[${bare}]`).hostname.slice(1, -1)
    const name = bare.toLowerCase()
    return name.endsWith('.') ? name.slice(0, -1) : name
  })
}

/** Host name of a Host or `:authority` value: no port, no brackets, lowercase, one trailing dot dropped. */
function hostName(host: string): string {
  let name = host
  if (name.startsWith('[')) {
    const end = name.indexOf(']')
    name = end === -1 ? name : name.slice(1, end)
  } else {
    const colon = name.lastIndexOf(':')
    if (colon !== -1 && name.indexOf(':') === colon) name = name.slice(0, colon)
  }
  name = name.toLowerCase()
  return name.endsWith('.') ? name.slice(0, -1) : name
}

/** True when `name` is one of `allowed`, or under a `.domain` entry. */
function hostAllowed(name: string, allowed: readonly string[]): boolean {
  return allowed.some((entry) => (entry.startsWith('.') ? name === entry.slice(1) || name.endsWith(entry) : name === entry))
}

/** Applies the defaults documented on `ServerConfig` and validates the numbers. */
export function resolveServerConfig(config: ServerConfig = {}): ResolvedServerConfig {
  const port = config.port ?? SERVER_DEFAULTS.port
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new FactoriaError('FCT_E011', `Invalid server config: port must be an integer from 0 to 65535, got ${String(port)}.`)
  }
  return Object.freeze({
    driver: config.driver ?? node(),
    host: config.host ?? SERVER_DEFAULTS.host,
    port,
    requestTimeout: positive('requestTimeout', config.requestTimeout ?? SERVER_DEFAULTS.requestTimeout),
    timeoutMode: timeoutModeOf('timeoutMode', config.timeoutMode ?? 'total'),
    headersTimeout: positive('headersTimeout', config.headersTimeout ?? SERVER_DEFAULTS.headersTimeout),
    keepAliveTimeout: positive('keepAliveTimeout', config.keepAliveTimeout ?? SERVER_DEFAULTS.keepAliveTimeout),
    bodyLimit: positive('bodyLimit', config.bodyLimit ?? SERVER_DEFAULTS.bodyLimit),
    securityHeaders: resolveSecurityHeaders(config.securityHeaders),
    internalHeaderPrefixes: Object.freeze([...(config.internalHeaderPrefixes ?? SERVER_DEFAULTS.internalHeaderPrefixes)]),
    trustProxy: config.trustProxy ?? false,
    allowedHosts: config.allowedHosts === undefined ? undefined : Object.freeze(validateAllowedHosts(config.allowedHosts)),
    routes: Object.freeze([...(config.routes ?? [])]),
    middleware: Object.freeze([...(config.middleware ?? [])]),
    compression: resolveCompression(config.compression),
    errorFormat: config.errorFormat,
    apiVersioning: config.apiVersioning,
    maintenance: config.maintenance,
    cspReport: config.cspReport,
  })
}

/**
 * Loads a `Lazy` value: a direct value is used as is; otherwise the loader is awaited and an ES
 * module's `default` export is unwrapped. `accepts(value, loaded)` says what counts as the value.
 */
async function unwrapLazy<T>(source: unknown, accepts: (value: unknown, loaded: boolean) => value is T, label: string): Promise<T> {
  if (accepts(source, false)) return source
  if (typeof source !== 'function') throw new FactoriaError('FCT_E025', `${BOOT_PREFIX} ${label} is not valid.`)
  let value: unknown = await (source as () => unknown)()
  if (!accepts(value, true) && typeof value === 'object' && value !== null && 'default' in value) value = value.default
  if (accepts(value, true)) return value
  throw new FactoriaError('FCT_E025', `${BOOT_PREFIX} ${label}: the loader did not return the expected value (or a module with a default export of it).`)
}

/**
 * Answer for a visit to `/<secret>` while down: sets the bypass cookie (HttpOnly, SameSite=Lax, Secure over
 * HTTPS) and redirects to `/`. The cookie holds the kernel's random token, never the secret.
 */
function bypassRedirect(secure: boolean, token: string): Response {
  const cookie = [`${MAINTENANCE_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', ...(secure ? ['Secure'] : [])].join('; ')
  return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': cookie } })
}

const isRouteFile = (value: unknown): value is RouteFile =>
  typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'routes'

/**
 * A registry entry is a middleware when it takes parameters; a zero-parameter function is a loader
 * (`() => import('./auth.ts')`) and is called once.
 */
const isMiddlewareSource = (value: unknown, loaded: boolean): value is Middleware =>
  typeof value === 'function' && (loaded || value.length > 0)

function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack, ...(isFactoriaError(error) ? { code: error.code, meta: error.meta } : {}) }
  }
  return { message: String(error) }
}

/** Headers a thrown error declares in `meta.headers`, kept only when the name and value are safe to send. */
const ERROR_HEADER_NAME = /^[a-z0-9-]+$/i
const ERROR_HEADER_DENIED = new Set(['content-type', 'content-length', 'set-cookie', 'transfer-encoding', 'connection'])

function headersFromMeta(declared: unknown): [string, string][] {
  if (typeof declared !== 'object' || declared === null || Array.isArray(declared)) return []
  return Object.entries(declared).filter((entry): entry is [string, string] => {
    const [name, value] = entry
    return typeof value === 'string' && ERROR_HEADER_NAME.test(name) && !ERROR_HEADER_DENIED.has(name.toLowerCase())
  })
}

function isSafeHost(host: string): boolean {
  if (host === '' || host.length > 255) return false
  for (const char of host) {
    const code = char.charCodeAt(0)
    const ok = (code >= 48 && code <= 58) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || char === '.' || char === '-' || char === '_' || char === '[' || char === ']'
    if (!ok) return false
  }
  return true
}

/**
 * True when the raw request target would be rewritten by WHATWG URL parsing into a different path
 * than the one a front proxy matched: any `\`, or a path segment that percent-decodes to `.` or `..`
 * (`%2e` in any case). Character loops only; the query and fragment are not inspected for dot segments.
 */
function hasPathConfusion(target: string): boolean {
  let segment = ''
  let inPath = true
  const isDotSegment = (): boolean => segment === '.' || segment === '..'
  for (let index = 0; index < target.length; index++) {
    const char = target[index] as string
    if (char === '\\') return true
    if (!inPath) continue
    if (char === '?' || char === '#') {
      if (isDotSegment()) return true
      inPath = false
    } else if (char === '/') {
      if (isDotSegment()) return true
      segment = ''
    } else if (char === '%' && target[index + 1] === '2' && (target[index + 2] === 'e' || target[index + 2] === 'E')) {
      segment += '.'
      index += 2
    } else {
      segment += char
    }
  }
  return inPath && isDotSegment()
}

/** Converts a Node request into a Fetch `Request`; the body stays a stream. Invalid targets are FCT_E047. */
function toWebRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const method = req.method ?? 'GET'
  const target = req.url ?? '/'
  const host = req.headers.host ?? (req.headers[':authority'] as string | undefined) ?? 'localhost'
  if (!target.startsWith('/') || !isSafeHost(host) || hasPathConfusion(target)) {
    throw new FactoriaError('FCT_E047', 'The request target or Host header is not valid.')
  }
  const encrypted = (req.socket as { encrypted?: boolean }).encrypted === true
  const headers = new Headers()
  for (const name in req.headers) {
    const value = req.headers[name]
    if (name.startsWith(':') || value === undefined) continue
    try {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item)
      else headers.set(name, value)
    } catch {
      // A header the Fetch API cannot represent is dropped.
    }
  }
  const length = req.headers['content-length']
  const hasBody =
    method !== 'GET' &&
    method !== 'HEAD' &&
    length !== '0' &&
    (length !== undefined || req.headers['transfer-encoding'] !== undefined || req.httpVersionMajor >= 2)
  try {
    return new Request(`${encrypted ? 'https' : 'http'}://${host}${target}`, {
      method,
      headers,
      signal,
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' } : {}),
    } as RequestInit)
  } catch (error) {
    throw new FactoriaError('FCT_E047', 'The request could not be read.', { cause: error })
  }
}

/**
 * Creates the kernel: loads `config.routes` and every `extend.router` registration into the router
 * bound as `'http.router'` (or a new one), compiles patterns, checks middleware names and schemas.
 * Call it after the app has registered (extensions and plugins are known by then).
 * Routes added to the router afterwards are not served.
 */
/** Route sources (route files and `extend.router` entries) already mounted on each router. */
const mountedSources = new WeakMap<Router, WeakSet<object>>()

/**
 * Loads `routes` and every `extend.router` registration into `router`, once per source, so the
 * `http()` plugin (on `app:booted`, for `fct route:list`) and `createHttpKernel` can both call it.
 * @internal
 */
export async function mountRoutes(app: AppContext, router: Router, routes: ResolvedServerConfig['routes']): Promise<void> {
  let mounted = mountedSources.get(router)
  if (mounted === undefined) {
    mounted = new WeakSet()
    mountedSources.set(router, mounted)
  }
  for (const source of routes) {
    // Route sources are loaders or RouteFile objects, so they always have an identity.
    const key = source as object
    if (mounted.has(key)) continue
    mounted.add(key)
    const file = await unwrapLazy(source, (value): value is RouteFile => isRouteFile(value), 'A route file')
    file.register(router)
  }
  // `extensions.get()` returns fresh entry objects, so dedupe on the registered function itself.
  for (const entry of app.extensions.get('router')) {
    const register = entry.args[0]
    if (mounted.has(register)) continue
    mounted.add(register)
    register(router)
  }
}

export async function createHttpKernel(app: AppContext, config: ServerConfig = {}): Promise<HttpKernel> {
  const resolved = resolveServerConfig(config)
  const logger = app.logger

  // ── routes ────────────────────────────────────────────────────────────────
  const router = app.container.has('http.router') ? app.container.make('http.router') : createRouter()
  await mountRoutes(app, router, resolved.routes)
  // Security headers per response: the nonce replaces `{nonce}`, and reporting directives are added when `cspReport` is set.
  const reporting = resolved.cspReport === undefined ? undefined : reportingDirectives(resolveCspReportPath(resolved.cspReport))
  const securityFor = (nonce: string | undefined): Required<SecurityHeadersOptions> => {
    let policy = resolved.securityHeaders.contentSecurityPolicy
    if (policy !== false && nonce !== undefined) policy = applyNonce(policy, nonce)
    if (policy !== false && reporting !== undefined) policy = `${policy}; ${reporting.directives}`
    return { ...resolved.securityHeaders, contentSecurityPolicy: policy }
  }
  // The CSP report endpoint: a POST route that never answers an error to the browser. Only mounted when `cspReport` is set.
  if (resolved.cspReport !== undefined) {
    const reportPath = resolveCspReportPath(resolved.cspReport)
    const onReport = resolved.cspReport.onReport
    router.post(reportPath, { bodyLimit: CSP_REPORT_MAX_BYTES }, async (ctx) => {
      const type = ctx.headers.get('content-type')
      if (isCspReportType(type)) {
        const body = await readCspReport(ctx.request)
        if (body !== undefined) {
          const report = parseCspReport(type ?? '', body)
          try {
            if (onReport !== undefined) onReport(report, ctx)
            else logCspReport(logger, report)
          } catch (error) {
            logger.error({ err: describeError(error) }, 'cspReport.onReport threw; the report is dropped')
          }
        }
      }
      return new Response(null, { status: 204 })
    })
  }

  // ── middleware registry (extend.middleware) ───────────────────────────────
  const registry = new Map<string, { readonly owner: string; readonly source: Lazy<Middleware> }>()
  for (const entry of app.extensions.get('middleware')) {
    const [name, source] = entry.args
    const existing = registry.get(name)
    if (existing !== undefined) {
      throw new FactoriaError('FCT_E025', `${BOOT_PREFIX} Middleware "${name}" is registered by both ${existing.owner} and ${entry.owner}.`)
    }
    registry.set(name, { owner: entry.owner, source })
  }
  const loadedMiddleware = new Map<string, Promise<Middleware>>()
  const middlewareByName = (name: string): Promise<Middleware> => {
    let promise = loadedMiddleware.get(name)
    if (promise === undefined) {
      const entry = registry.get(name)
      if (entry === undefined) {
        return Promise.reject(new FactoriaError('FCT_E025', `${BOOT_PREFIX} Unknown middleware "${name}". Register it with extend.middleware('${name}', …).`))
      }
      promise = unwrapLazy(entry.source, isMiddlewareSource, `Middleware "${name}"`)
      loadedMiddleware.set(name, promise)
      promise.catch(() => loadedMiddleware.delete(name))
    }
    return promise
  }
  const assertKnown = (refs: readonly MiddlewareRef[], where: string): void => {
    for (const ref of refs) {
      if (typeof ref === 'string' && !registry.has(ref)) {
        throw new FactoriaError('FCT_E025', `${BOOT_PREFIX} Unknown middleware "${ref}" used by ${where}. Register it with extend.middleware('${ref}', …).`)
      }
    }
  }
  assertKnown(resolved.middleware, 'the global middleware list')

  // ── route table ───────────────────────────────────────────────────────────
  const versioning = resolveVersioning(resolved.apiVersioning)
  // The bypass token is random per kernel, so a restart invalidates every bypass cookie.
  const maintenance =
    resolved.maintenance === undefined
      ? undefined
      : {
          gate: createMaintenanceGate(resolved.maintenance.file ?? defaultMaintenanceFile(app.rootDir)),
          token: randomToken(24, 'base64url'),
        }
  // Versions the routes declare: what a request may ask for, and what the boot check validates.
  const servedVersions = new Set(mountedRoutes(router).flatMap((route) => (route.options.version === undefined ? [] : [route.options.version])))
  if (versioning !== undefined) assertSupportedVersions(versioning, [...servedVersions])
  const adapters = app.extensions.get('validator').map((entry) => entry.args[0])
  const table: RouteRuntime[] = mountedRoutes(router).map((mounted) => {
    const where = `${mounted.method} ${mounted.entry.pattern}`
    assertKnown(mounted.middleware, `route ${where}`)
    const schemas: { -readonly [K in keyof RouteRuntime['schemas']]: StandardSchemaV1 } = {}
    for (const part of ['params', 'query', 'body', 'response'] as const) {
      const schema = (mounted.options as RouteSchemas)[part]
      if (schema !== undefined) schemas[part] = toStandardSchema(schema, adapters, `${part} of route ${where}`)
    }
    return {
      ...mounted,
      info: Object.freeze({
        name: mounted.entry.name,
        method: mounted.method,
        pattern: mounted.entry.pattern,
        ...(mounted.options.meta === undefined ? {} : { meta: Object.freeze({ ...mounted.options.meta }) }),
      }),
      schemas,
      timeout: positive(`timeout of route ${where}`, mounted.options.timeout ?? resolved.requestTimeout),
      timeoutMode: timeoutModeOf(`timeoutMode of route ${where}`, mounted.options.timeoutMode ?? resolved.timeoutMode),
      bodyLimit: positive(`bodyLimit of route ${where}`, mounted.options.bodyLimit ?? resolved.bodyLimit),
      deprecation: mounted.options.deprecated === undefined ? [] : deprecationHeaders(mounted.options.deprecated, where),
      errorFormat: mounted.options.errorFormat,
      idempotency: resolveIdempotency(
        mounted.options.idempotent,
        () => (app.container.has('cache' as never) ? (app.container.make('cache' as never) as { store(): IdempotencyStore }).store() : undefined),
        where,
      ),
    }
  })
  // Built once at boot: per-request matching is then a map lookup plus a trie walk, not a scan of the table.
  const matcher = versioning === undefined ? createRouteMatcher(table) : undefined
  const versionedMatcher = versioning === undefined ? undefined : createVersionedMatcher(table)

  // ── extend.context ────────────────────────────────────────────────────────
  const contextFactories = app.extensions.get('context').map((entry) => {
    const [name, factory] = entry.args
    if (RESERVED_CONTEXT_KEYS.has(name)) {
      throw new FactoriaError('FCT_E025', `${BOOT_PREFIX} [${entry.owner}] extend.context("${name}") collides with a built-in HttpContext field.`)
    }
    return { name, factory } as const
  })

  // ── route-scoped plugins ──────────────────────────────────────
  let routeScoped: ReadonlySet<string> | undefined
  const routeScopedPlugins = (): ReadonlySet<string> => {
    routeScoped ??= new Set(app.plugins.filter((plugin) => plugin.scope === 'routes').map((plugin) => plugin.name))
    return routeScoped
  }
  const hooksFor = (groupPlugins: ReadonlySet<string>): HttpHookEmitter => {
    const scoped = routeScopedPlugins()
    if (scoped.size === 0) return asHttpHooks(app.hooks)
    return asHttpHooks(app.hooks.scoped((owner) => owner === undefined || !scoped.has(owner) || groupPlugins.has(owner)))
  }
  const noPlugins: ReadonlySet<string> = new Set()

  // ── in-flight accounting ──────────────────────────────────────────────────
  let inFlight = 0
  let stopping = false
  const waiters = new Set<() => void>()
  const begin = (): void => {
    inFlight++
  }
  const end = (): void => {
    inFlight--
    if (inFlight === 0) for (const wake of waiters) wake()
  }

  /** Response for errors raised before a request context exists (shutdown, unreadable request). */
  const bareError = (error: FactoriaError, forced?: Headers): Response => {
    const problem = toProblemDetails(error, { debug: app.debug })
    return finalizeResponse(problemResponse(error.status === 503 ? { ...problem, title: 'Service Unavailable' } : problem), {
      helperHeaders: new Headers(),
      security: resolved.securityHeaders,
      secure: false,
      requestId: crypto.randomUUID(),
      head: false,
      ...(forced === undefined ? {} : { forced }),
    })
  }

  // ── one request ───────────────────────────────────────────────────────────
  async function handle(input: Request, options: FetchOptions): Promise<Response> {
    const startedAt = Date.now()
    const request = stripInternalRequestHeaders(input, resolved.internalHeaderPrefixes)
    const clientId = request.headers.get('x-request-id')
    const requestContext = createRequestContext(clientId !== null && isValidRequestId(clientId) ? { requestId: clientId } : {})
    const url = new URL(request.url)

    const timeoutController = new AbortController()
    const signals = [request.signal, timeoutController.signal]
    if (options.signal !== undefined) signals.push(options.signal)
    let timer: ReturnType<typeof setTimeout> | undefined
    let timeoutMs = resolved.requestTimeout
    const arm = (ms: number): void => {
      clearTimeout(timer)
      timeoutMs = ms
      timer = setTimeout(
        () => timeoutController.abort(new FactoriaError('FCT_E044', `The handler did not finish within ${ms} ms.`, { expose: true, meta: { timeout: ms } })),
        Math.max(0, ms - (Date.now() - startedAt)),
      )
    }
    arm(resolved.requestTimeout)
    let timeoutMode: TimeoutMode = resolved.timeoutMode
    /** Set once an idle-mode body takes over the timer; `handle()` must then leave the timer running. */
    let idleStreaming = false
    const rearmIdle = (): void => {
      clearTimeout(timer)
      const ms = timeoutMs
      timer = setTimeout(
        () => timeoutController.abort(new FactoriaError('FCT_E044', `The response stream sent nothing for ${ms} ms.`, { expose: true, meta: { timeout: ms, timeoutMode: 'idle' } })),
        ms,
      )
    }
    const stopTimer = (): void => clearTimeout(timer)

    const ctx = {
      request,
      url,
      method: request.method,
      headers: request.headers,
      params: Object.create(null) as Record<string, string>,
      query: searchParamsToRecord(url.searchParams),
      body: undefined,
      signal: AbortSignal.any(signals),
      requestId: requestContext.requestId,
      route: undefined,
      clientIp: clientAddress(request.headers, resolved.trustProxy, options.remoteAddress),
      state: Object.create(null) as Record<string, unknown>,
      response: createResponseHelpers(),
    } as MutableContext
    // One nonce per request, exposed to handlers and views as `ctx.state.cspNonce`. Created only when the policy uses it.
    const nonce = wantsNonce(resolved.securityHeaders.contentSecurityPolicy) ? createNonce() : undefined
    if (nonce !== undefined) ctx.state.cspNonce = nonce
    markRequestBound(ctx)
    requestContext.http = ctx

    // the server span published on `factoria:http.request`. The name is `{method}` until a
    // route matches, then `{method} {pattern}`; it never carries the raw path.
    const span: HttpSpanInfo = {
      name: request.method,
      kind: 'server',
      attributes: {
        'http.request.method': request.method,
        'url.path': url.pathname,
        'url.scheme': url.protocol.slice(0, -1),
      },
      status: 'unset',
    }
    /** True when the client (not the request timeout) ended the request. */
    const clientCancelled = (): boolean =>
      !timeoutController.signal.aborted && (request.signal.aborted || options.signal?.aborted === true)
    const recordStatus = (status: number): void => {
      span.attributes['http.response.status_code'] = status
      if (status >= 500 && !clientCancelled()) {
        span.status = 'error'
        span.attributes['error.type'] = String(status)
      }
    }
    for (const { name, factory } of contextFactories) {
      let evaluated = false
      let value: unknown
      Object.defineProperty(ctx, name, {
        enumerable: true,
        configurable: true,
        get() {
          if (!evaluated) {
            value = factory(ctx)
            evaluated = true
          }
          return value
        },
      })
    }

    let hooks: HttpHookEmitter = hooksFor(noPlugins)
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutController.signal.addEventListener('abort', () => reject(timeoutController.signal.reason), { once: true })
    })
    // Raced below; this keeps a timeout that fires after the race settled from becoming an unhandled rejection.
    timeoutPromise.catch(() => {})

    let routeErrorFormat: ErrorFormat | undefined
    const errorResponse = async (error: unknown): Promise<Response> => {
      try {
        await hooks.emit('http:error', error, ctx)
      } catch (hookError) {
        logger.error({ requestId: ctx.requestId, err: describeError(hookError) }, 'A http:error listener threw; the error is ignored')
      }
      const problem = toProblemDetails(error, { requestId: ctx.requestId, debug: app.debug })
      if (problem.status >= 500) {
        logger.error({ requestId: ctx.requestId, status: problem.status, code: problem.code, method: ctx.method, path: url.pathname, err: describeError(error) }, 'Request failed')
      }
      const errorHeaders = isFactoriaError(error) ? headersFromMeta(error.meta.headers) : []
      const problemAnswer = (body: ProblemDetails): Response => {
        const answer = problemResponse(body)
        if (isFactoriaError(error) && error.code === 'FCT_E041' && Array.isArray(error.meta.allow)) {
          answer.headers.set('allow', error.meta.allow.join(', '))
        }
        for (const [name, value] of errorHeaders) answer.headers.set(name, value)
        return answer
      }
      const formatter = routeErrorFormat ?? resolved.errorFormat
      if (formatter !== undefined) {
        try {
          const formatted = await formatter(problem, error, ctx)
          if (formatted instanceof Response) {
            // The formatter's own headers win; the error's declared headers fill in the rest. applyHeaders rebuilds
            // the Response, so a fetch() Response with immutable headers works too.
            const missing = errorHeaders.filter(([name]) => !formatted.headers.has(name))
            return missing.length === 0 ? formatted : applyHeaders(formatted, missing)
          }
          if (formatted !== undefined) return problemAnswer(formatted)
        } catch (formatError) {
          logger.error({ requestId: ctx.requestId, err: describeError(formatError) }, 'errorFormat threw; the default error body is used')
        }
      }
      // in debug, a browser gets the development error page for 5xx; API clients and
      // production always get Problem Details.
      if (app.debug && problem.status >= 500 && prefersHtml(request.headers.get('accept'))) {
        return new Response(renderDevErrorPage(error, problem, { method: ctx.method, url: url.pathname + url.search, headers: request.headers }), {
          status: problem.status,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            // The page has an inline <style> only; no scripts, no external loads.
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
          },
        })
      }
      return problemAnswer(problem)
    }

    const dispatch = async (chain: readonly MiddlewareRef[], index: number, terminal: () => Promise<Response>): Promise<Response> => {
      const ref = chain[index]
      if (ref === undefined) return terminal()
      const middleware = typeof ref === 'string' ? await middlewareByName(ref) : ref
      let called = false
      const next = async (): Promise<Response> => {
        if (called) throw new FactoriaError('FCT_E049', 'A middleware called next() more than once.')
        called = true
        return dispatch(chain, index + 1, terminal)
      }
      const result = await middleware(ctx, next)
      if (!(result instanceof Response)) {
        throw new FactoriaError('FCT_E049', `Middleware "${typeof ref === 'string' ? ref : ref.name || '<anonymous>'}" must return a Response; return the result of next().`)
      }
      return result
    }

    const runRoute = async (route: RouteRuntime): Promise<Response> => {
      let body: unknown
      if (route.schemas.body !== undefined) body = await parseBody(ctx.request, route.bodyLimit)

      const issues: ValidationIssue[] = []
      const outputs: Partial<Record<InputPart, unknown>> = {}
      const parts: readonly (readonly [InputPart, StandardSchemaV1 | undefined, unknown])[] = [
        ['params', route.schemas.params, ctx.params],
        ['query', route.schemas.query, ctx.query],
        ['body', route.schemas.body, body],
      ]
      for (const [part, schema, value] of parts) {
        if (schema === undefined) continue
        const result = await validatePart(schema, value, part)
        if (result.ok) outputs[part] = result.value
        else issues.push(...result.issues)
      }
      if (issues.length > 0) throw new FactoriaError('FCT_E042', 'The request failed validation.', { issues })
      if (route.schemas.params !== undefined) ctx.params = outputs.params as Record<string, string>
      if (route.schemas.query !== undefined) ctx.query = outputs.query as Record<string, string | string[]>
      if (route.schemas.body !== undefined) ctx.body = outputs.body

      await hooks.emit('http:beforeHandler', ctx)
      const early = await hooks.runInterceptors('http:beforeHandler', ctx)
      if (early !== undefined) return early

      const returned = await route.handler(ctx as unknown as HandlerContext<string, RouteSchemas>)
      if (returned instanceof Response || route.schemas.response === undefined) return toResponse(returned)

      const checked = await validateResponse(route.schemas.response, returned)
      if ('issues' in checked) {
        throw new FactoriaError('FCT_E050', `The response of ${route.method} ${route.entry.pattern} does not match its response schema.`, {
          meta: { issues: checked.issues },
        })
      }
      return toResponse(checked.value)
    }

    /** The matched route's deprecation headers; set once a route matches, so every answer for it carries them. */
    let deprecation: readonly (readonly [string, string])[] = []
    const execute = async (): Promise<Response> => {
      // The match is a pure lookup. It runs before `http:request` only so the hooks of route-scoped
      // plugins can be limited to the matched route's groups; errors surface after the hook.
      let found: MatchResult<RouteRuntime> | undefined
      let matchError: unknown
      try {
        if (matcher !== undefined) {
          found = matcher.match(ctx.method, splitPath(url.pathname))
        } else if (versioning !== undefined && versionedMatcher !== undefined) {
          const requested = readRequestVersion(versioning, url, request.headers)
          if (requested.version !== undefined && !servedVersions.has(requested.version)) {
            throw unsupportedVersion(requested.version, [...servedVersions].toSorted())
          }
          found = versionedMatcher.match(ctx.method, splitPath(requested.pathname), requested.version)
        }
      } catch (error) {
        matchError = error
      }
      if (found?.type === 'match') hooks = hooksFor(found.route.plugins)

      await hooks.emit('http:request', ctx)
      const intercepted = await hooks.runInterceptors('http:request', ctx)
      if (intercepted !== undefined) return intercepted

      if (found === undefined) throw matchError
      if (maintenance !== undefined) {
        const down = await maintenance.gate.current()
        if (down !== undefined) {
          const routeAllowed = found.type === 'match' && found.route.options.meta?.maintenance === 'allow'
          const secret = down.secret
          if (secret !== undefined && ctx.method === 'GET' && safeEqual(url.pathname, `/${secret}`)) {
            return bypassRedirect(isSecureRequest(url, request.headers, resolved.trustProxy, options.remoteAddress), maintenance.token)
          }
          if (!isMaintenanceExempt(ctx, down, resolved.maintenance, routeAllowed, maintenance.token)) {
            throw maintenanceError(down)
          }
        }
      }
      if (found.type === 'not-found') throw new FactoriaError('FCT_E040', `No route matches ${ctx.method} ${url.pathname}.`)
      if (found.type === 'method-not-allowed') {
        throw new FactoriaError('FCT_E041', `${ctx.method} is not allowed for ${url.pathname}. Allowed: ${found.allow.join(', ')}.`, { meta: { allow: found.allow } })
      }
      const route = found.route
      deprecation = route.deprecation
      if (versioning !== undefined && route.options.version !== undefined) {
        ctx.state.apiVersion = route.options.version
        const versionHeaders = versioning.deprecation.get(route.options.version)
        if (versionHeaders !== undefined) deprecation = [...deprecation, ...versionHeaders]
      }
      routeErrorFormat = route.errorFormat
      ctx.params = found.params
      ctx.route = route.info
      span.name = `${ctx.method} ${route.entry.pattern}`
      span.attributes['http.route'] = route.entry.pattern
      hooks = hooksFor(route.plugins)
      if (route.timeout !== timeoutMs) arm(route.timeout)
      timeoutMode = route.timeoutMode
      await hooks.emit('http:routeMatched', ctx)

      checkContentLength(request, route.bodyLimit)
      // One capped stream feeds both the handler (`ctx.request`) and `parseBody`, so the limit also holds
      // for chunked bodies and for routes without a body schema.
      ctx.request = capRequestBody(request, route.bodyLimit)
      // Idempotency wraps only the handler: middleware (auth, rate limits) runs first on every request, so a
      // stored response is never replayed to a caller the middleware rejects.
      return await dispatch([...resolved.middleware, ...route.middleware], 0, () =>
        route.idempotency === undefined ? runRoute(route) : runIdempotent(ctx, route.idempotency, () => runRoute(route)),
      )
    }

    const respond = async (): Promise<Response> => {
      let response: Response
      try {
        const traceContext: HttpRequestTraceContext = { request, ctx, span }
        response = await traceAsync(TRACING_CHANNELS.httpRequest, traceContext, async () => {
          let result: Response
          try {
            result = await Promise.race([execute(), timeoutPromise])
          } catch (error) {
            // 4xx and a client cancellation are normal outcomes, not span errors; any other 5xx records
            // the span first and then rethrows, so subscribers see `error` with a complete span.
            const status = isFactoriaError(error) ? error.status : 500
            if (status >= 500 && !clientCancelled()) {
              recordStatus(status)
              throw error
            }
            result = await errorResponse(error)
          }
          recordStatus(result.status)
          return result
        })
      } catch (error) {
        response = await errorResponse(error)
      }
      if (deprecation.length > 0) response = applyHeaders(response, deprecation)
      try {
        response = await hooks.applyFilters('http:response', response, ctx)
      } catch (error) {
        response = await errorResponse(error)
      }
      // Allocated only when a header must be forced; the common request sends none.
      const forced = stopping || reporting !== undefined ? new Headers() : undefined
      if (forced !== undefined) {
        if (stopping) forced.set('connection', 'close')
        if (reporting !== undefined) forced.set('reporting-endpoints', reporting.endpoints)
      }
      const finalized = finalizeResponse(response, {
        helperHeaders: ctx.response.headers,
        security: securityFor(nonce),
        secure: isSecureRequest(url, request.headers, resolved.trustProxy, options.remoteAddress),
        requestId: ctx.requestId,
        head: ctx.method === 'HEAD',
        ...(forced === undefined ? {} : { forced }),
      })
      // Idle mode wraps the handler's body before compression, so an encoder holding bytes back cannot
      // look like a quiet stream.
      const timed = timeoutMode === 'idle' && finalized.body !== null && !timeoutController.signal.aborted
        ? withBody(finalized, idleTimedBody(finalized.body, timeoutController.signal, rearmIdle, stopTimer))
        : finalized
      if (timed !== finalized) {
        idleStreaming = true
        rearmIdle()
      }
      // Compression is the last transform: it sees the final headers. A handler opts out per response
      // with `cache-control: no-transform`.
      if (resolved.compression === false) return timed
      const encoding = negotiateEncoding(request.headers.get('accept-encoding'), resolved.compression.encodings)
      return encoding === undefined ? timed : compressResponse(timed, encoding, resolved.compression.threshold)
    }

    try {
      return await runWithContext(requestContext, () => app.container.run(respond))
    } finally {
      if (!idleStreaming) clearTimeout(timer)
      // A failing disposer is logged, never thrown: the response has already been produced.
      await disposeRequestContext(requestContext).catch((error: unknown) => {
        logger.error({ requestId: requestContext.requestId, err: describeError(error) }, 'Disposing the request context failed')
      })
    }
  }

  async function serve(request: Request, options: FetchOptions = {}): Promise<Response> {
    if (stopping) {
      return bareError(new FactoriaError('FCT_E049', 'The server is shutting down; retry on another instance.', { status: 503, expose: true }), new Headers({ connection: 'close', 'retry-after': '1' }))
    }
    if (resolved.allowedHosts !== undefined && !hostAllowed(hostName(new URL(request.url).host), resolved.allowedHosts)) {
      return bareError(new FactoriaError('FCT_E047', 'The request target or Host header is not valid.'))
    }
    try {
      return await handle(request, options)
    } catch (error) {
      logger.error({ err: describeError(error) }, 'Unhandled error in the HTTP kernel')
      return bareError(new FactoriaError('FCT_E049', 'Unhandled error in the HTTP kernel.', { cause: error }))
    }
  }

  // ── Node adapter ──────────────────────────────────────────────────────────
  async function writeNodeResponse(req: IncomingMessage, res: ServerResponse, response: Response): Promise<void> {
    res.statusCode = response.status
    const http2 = req.httpVersionMajor >= 2
    for (const [name, value] of response.headers) {
      if (name === 'set-cookie' || (http2 && HTTP1_ONLY_HEADERS.has(name))) continue
      res.setHeader(name, value)
    }
    const cookies = response.headers.getSetCookie()
    if (cookies.length > 0) res.setHeader('set-cookie', cookies)
    if (response.body === null) {
      res.end()
      return
    }
    // An in-memory body is written in one call: no stream, no pipeline.
    const raw = rawBodyOf(response)
    if (raw !== undefined) {
      res.end(raw)
      return
    }
    ;(res as { flushHeaders?: () => void }).flushHeaders?.()
    // Streamed straight through: nothing is buffered, and a client disconnect cancels the source.
    try {
      await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), res)
    } catch (error) {
      if (!res.destroyed) logger.error({ err: describeError(error) }, 'The response stream failed')
    }
  }

  const kernel: HttpKernel = {
    get inFlight() {
      return inFlight
    },

    async fetch(request, options) {
      begin()
      try {
        return await serve(request, options)
      } finally {
        end()
      }
    },

    async handleNode(req, res) {
      begin()
      const controller = new AbortController()
      const onClose = (): void => {
        // `writableEnded` exists on HTTP/1 and HTTP/2 compat responses; a close before end() is a client abort.
        if (!res.writableEnded) controller.abort()
      }
      res.once('close', onClose)
      try {
        let response: Response
        try {
          const request = toWebRequest(req, controller.signal)
          response = await serve(request, { signal: controller.signal, ...(req.socket.remoteAddress === undefined ? {} : { remoteAddress: req.socket.remoteAddress }) })
        } catch (error) {
          response = bareError(isFactoriaError(error) ? error : new FactoriaError('FCT_E047', 'The request could not be read.', { cause: error }))
        }
        await writeNodeResponse(req, res, response)
      } catch (error) {
        logger.error({ err: describeError(error) }, 'Writing the response failed')
        if (res.headersSent) res.destroy()
        else {
          res.statusCode = 500
          res.end()
        }
      } finally {
        res.off('close', onClose)
        end()
      }
    },

    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const listeners = app.hooks.listeners('http:upgrade' as never).filter((listener) => listener.owner === undefined || !routeScopedPlugins().has(listener.owner))
      if (stopping || listeners.length === 0) {
        const status = stopping ? '503 Service Unavailable' : '426 Upgrade Required'
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
        socket.destroy()
        return
      }
      // Same rule as for regular requests: listeners never see internal headers.
      const prefixes = resolved.internalHeaderPrefixes
      for (const name of Object.keys(req.headers)) {
        if (isInternalHeader(name, prefixes)) delete req.headers[name]
      }
      const kept: string[] = []
      for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index] as string
        if (!isInternalHeader(name, prefixes)) kept.push(name, req.rawHeaders[index + 1] as string)
      }
      req.rawHeaders.splice(0, req.rawHeaders.length, ...kept)
      hooksFor(noPlugins)
        .emit('http:upgrade', req, socket, head)
        .catch((error: unknown) => {
          logger.error({ err: describeError(error) }, 'A http:upgrade listener threw')
          socket.destroy()
        })
    },

    drain(timeout) {
      if (inFlight === 0) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const done = (): void => {
          clearTimeout(timer)
          waiters.delete(done)
          resolve(true)
        }
        timer = setTimeout(() => {
          waiters.delete(done)
          resolve(false)
        }, timeout)
        waiters.add(done)
      })
    },

    stopAccepting() {
      stopping = true
    },
  }
  return kernel
}
