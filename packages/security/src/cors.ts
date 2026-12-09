import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { CorsOptions } from './contracts.ts'
import { addVary, withHeaders } from './util.ts'
import type { Middleware } from './util.ts'

const DEFAULT_METHODS = ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']

/** The request fields a preflight reads; `url` is needed only when `paths` is set. */
type PreflightContext = Pick<HttpContext, 'method' | 'headers'> & { readonly url?: URL }

/** Throws FCT_E024 for a policy browsers would refuse: a wildcard origin together with credentials, or a malformed suffix. */
export function assertCorsOptions(options: CorsOptions): void {
  if (options.credentials === true && options.origins.includes('*')) {
    throw new FactoriaError('FCT_E024', '[@factoria-js/security] Invalid cors options: origins: [\'*\'] cannot be combined with credentials: true. List the exact origins instead.')
  }
  for (const suffix of options.originSuffixes ?? []) {
    if (suffix === '' || /[\s:*/]/.test(suffix) || suffix.startsWith('.')) {
      throw new FactoriaError('FCT_E024', `[@factoria-js/security] Invalid cors options: originSuffixes entry '${suffix}' must be a bare host such as 'factoria.id' (no scheme, port, '/', '*', whitespace or leading dot).`)
    }
  }
}

/** True for an `https:` origin whose host is one of `suffixes` or a subdomain of one. The header must equal `URL.origin`. */
function matchesSuffix(origin: string, suffixes: readonly string[]): boolean {
  if (suffixes.length === 0) return false
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.origin !== origin || url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  return suffixes.some((suffix) => {
    const lower = suffix.toLowerCase()
    return host === lower || host.endsWith(`.${lower}`)
  })
}

/** Whether a requested method passes `rejectUnlistedMethods`; always true when that option is off. */
function methodGate(options: CorsOptions): (requested: string) => boolean {
  if (options.rejectUnlistedMethods !== true) return () => true
  const listed = new Set((options.methods ?? DEFAULT_METHODS).map((method) => method.toUpperCase()))
  return (requested) => listed.has(requested.toUpperCase())
}

interface Policy {
  readonly wildcard: boolean
  readonly allowed: ReadonlySet<string>
  /** The `Access-Control-Allow-Origin` value for the request's origin, or undefined when not allowed. */
  readonly originFor: (origin: string | null) => string | undefined
  readonly common: (headers: Headers, origin: string) => void
}

function policyOf(options: CorsOptions): Policy {
  assertCorsOptions(options)
  const wildcard = options.origins.includes('*')
  const allowed = new Set(options.origins)
  const suffixes = options.originSuffixes ?? []
  return {
    wildcard,
    allowed,
    originFor: (origin) => (origin !== null && (wildcard || allowed.has(origin) || matchesSuffix(origin, suffixes)) ? origin : undefined),
    common(headers, origin) {
      headers.set('access-control-allow-origin', wildcard ? '*' : origin)
      if (options.credentials === true) headers.set('access-control-allow-credentials', 'true')
    },
  }
}

/**
 * Answers a CORS preflight (`OPTIONS` with `Access-Control-Request-Method`) from an allowed origin
 * with 204 and the allow headers; returns `undefined` for anything else, so a disallowed origin
 * gets no `Access-Control-*` header. Router-less: the `security()` plugin runs it in the
 * `http:request` hook, because the router has no `OPTIONS` routes. `paths` scopes it to listed pathnames.
 */
export function corsPreflight(options: CorsOptions): (ctx: PreflightContext) => Response | undefined {
  return preflightOf(options, true)
}

/** The preflight answer. `scoped` is false for the `cors()` middleware, which ignores `paths`. */
function preflightOf(options: CorsOptions, scoped: boolean): (ctx: PreflightContext) => Response | undefined {
  const policy = policyOf(options)
  const methodAllowed = methodGate(options)
  const paths = scoped && options.paths !== undefined ? new Set(options.paths) : undefined
  const methods = (options.methods ?? DEFAULT_METHODS).join(', ')
  const maxAge = String(options.maxAge ?? 600)
  return (ctx) => {
    const requested = ctx.headers.get('access-control-request-method')
    if (ctx.method !== 'OPTIONS' || requested === null) return undefined
    if (paths !== undefined && (ctx.url === undefined || !paths.has(ctx.url.pathname))) return undefined
    if (!methodAllowed(requested)) return undefined
    const origin = policy.originFor(ctx.headers.get('origin'))
    if (origin === undefined) return undefined
    const headers = new Headers()
    policy.common(headers, origin)
    headers.set('access-control-allow-methods', methods)
    const allowHeaders = options.allowHeaders?.join(', ') ?? ctx.headers.get('access-control-request-headers')
    if (allowHeaders !== null && allowHeaders !== '') headers.set('access-control-allow-headers', allowHeaders)
    headers.set('access-control-max-age', maxAge)
    if (!policy.wildcard) addVary(headers, 'Origin')
    addVary(headers, 'Access-Control-Request-Method', 'Access-Control-Request-Headers')
    return new Response(null, { status: 204, headers })
  }
}

/**
 * The `http:response` filter behind `applyOnError`: gives an error response (status 400 and up) to an allowed
 * origin the CORS headers that the `cors()` middleware could not add, because the error was thrown before
 * the middleware returned. Responses below 400, preflights and responses already carrying
 * `Access-Control-Allow-Origin` pass through unchanged.
 */
export function corsErrorHeaders(options: CorsOptions): (response: Response, ctx: PreflightContext & { readonly url: URL }) => Response {
  const policy = policyOf(options)
  const methodAllowed = methodGate(options)
  const paths = options.paths !== undefined ? new Set(options.paths) : undefined
  const exposed = options.exposeHeaders?.join(', ')

  return (response, ctx) => {
    if (response.status < 400 || response.headers.has('access-control-allow-origin')) return response
    if (ctx.method === 'OPTIONS' && ctx.headers.get('access-control-request-method') !== null) return response
    if (paths !== undefined && !paths.has(ctx.url.pathname)) return response
    if (!methodAllowed(ctx.method)) return response
    const origin = policy.originFor(ctx.headers.get('origin'))
    return withHeaders(response, (headers) => {
      if (!policy.wildcard) addVary(headers, 'Origin')
      if (origin === undefined) return
      policy.common(headers, origin)
      if (exposed !== undefined && exposed !== '') headers.set('access-control-expose-headers', exposed)
    })
  }
}

/**
 * CORS with exact origin matching.
 *
 * A preflight reaching this middleware (for example on a route you mounted for `OPTIONS`) is
 * answered 204 with the allow headers. Other responses to an allowed origin get
 * `Access-Control-Allow-Origin` and `Vary: Origin` (plus `Allow-Credentials` when set). A
 * disallowed origin gets no `Access-Control-*` header at all, so the browser blocks the script.
 *
 * `paths` is ignored here, because the route this middleware is attached to already scopes it.
 * A refused preflight (see `rejectUnlistedMethods`) goes to the route untouched, with no `Access-Control-*` header.
 */
export function cors(options: CorsOptions): Middleware {
  const policy = policyOf(options)
  const preflight = preflightOf(options, false)
  const methodAllowed = methodGate(options)
  const exposed = options.exposeHeaders?.join(', ')

  return async (ctx, next) => {
    const answered = preflight(ctx)
    if (answered !== undefined) return answered
    const requested = ctx.headers.get('access-control-request-method')
    if (ctx.method === 'OPTIONS' && requested !== null && !methodAllowed(requested)) return next()
    const origin = policy.originFor(ctx.headers.get('origin'))
    const response = await next()
    return withHeaders(response, (headers) => {
      if (!policy.wildcard) addVary(headers, 'Origin')
      if (origin === undefined) return
      policy.common(headers, origin)
      if (exposed !== undefined && exposed !== '') headers.set('access-control-expose-headers', exposed)
    })
  }
}
