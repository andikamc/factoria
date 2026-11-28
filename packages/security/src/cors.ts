import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { CorsOptions } from './contracts.ts'
import { addVary, withHeaders } from './util.ts'
import type { Middleware } from './util.ts'

const DEFAULT_METHODS = ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE']

/** Throws FCT_E024 for a policy browsers would refuse: a wildcard origin together with credentials. */
export function assertCorsOptions(options: CorsOptions): void {
  if (options.credentials === true && options.origins.includes('*')) {
    throw new FactoriaError('FCT_E024', '[@factoria-js/security] Invalid cors options: origins: [\'*\'] cannot be combined with credentials: true. List the exact origins instead.')
  }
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
  return {
    wildcard,
    allowed,
    originFor: (origin) => (origin !== null && (wildcard || allowed.has(origin)) ? origin : undefined),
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
 * `http:request` hook, because the router has no `OPTIONS` routes.
 */
export function corsPreflight(options: CorsOptions): (ctx: Pick<HttpContext, 'method' | 'headers'>) => Response | undefined {
  const policy = policyOf(options)
  const methods = (options.methods ?? DEFAULT_METHODS).join(', ')
  const maxAge = String(options.maxAge ?? 600)
  return (ctx) => {
    if (ctx.method !== 'OPTIONS' || ctx.headers.get('access-control-request-method') === null) return undefined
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
 * CORS with exact origin matching.
 *
 * A preflight reaching this middleware (for example on a route you mounted for `OPTIONS`) is
 * answered 204 with the allow headers. Other responses to an allowed origin get
 * `Access-Control-Allow-Origin` and `Vary: Origin` (plus `Allow-Credentials` when set). A
 * disallowed origin gets no `Access-Control-*` header at all, so the browser blocks the script.
 */
export function cors(options: CorsOptions): Middleware {
  const policy = policyOf(options)
  const preflight = corsPreflight(options)
  const exposed = options.exposeHeaders?.join(', ')

  return async (ctx, next) => {
    const answered = preflight(ctx)
    if (answered !== undefined) return answered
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
