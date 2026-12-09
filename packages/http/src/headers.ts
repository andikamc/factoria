import type { ResolvedServerConfig, SecurityHeadersOptions, ServerConfig } from './contracts.ts'
import { attachRawBody, rawBodyOf } from './response.ts'

/** Always stripped, whatever `internalHeaderPrefixes` says (CVE-2025-29927). */
const ALWAYS_STRIPPED = 'x-middleware-subrequest'
const REQUEST_ID_MAX = 128

export const DEFAULT_SECURITY_HEADERS: Required<SecurityHeadersOptions> = {
  hsts: 'max-age=31536000; includeSubDomains',
  contentSecurityPolicy: "default-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  frameOptions: 'DENY',
  referrerPolicy: 'no-referrer',
}

export function resolveSecurityHeaders(options: SecurityHeadersOptions | undefined): Required<SecurityHeadersOptions> {
  return {
    hsts: options?.hsts ?? DEFAULT_SECURITY_HEADERS.hsts,
    contentSecurityPolicy: options?.contentSecurityPolicy ?? DEFAULT_SECURITY_HEADERS.contentSecurityPolicy,
    frameOptions: options?.frameOptions ?? DEFAULT_SECURITY_HEADERS.frameOptions,
    referrerPolicy: options?.referrerPolicy ?? DEFAULT_SECURITY_HEADERS.referrerPolicy,
  }
}

/** True for `x-middleware-subrequest` and any name starting with one of `prefixes` (case-insensitive). Internal to the package. */
export function isInternalHeader(name: string, prefixes: readonly string[]): boolean {
  const lower = name.toLowerCase()
  return lower === ALWAYS_STRIPPED || prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))
}

/** Names of the request headers that must not reach routing or middleware. */
export function internalHeaderNames(headers: Headers, prefixes: readonly string[]): string[] {
  const found: string[] = []
  for (const [name] of headers) {
    if (isInternalHeader(name, prefixes)) found.push(name)
  }
  return found
}

/**
 * Returns a request without framework-internal headers. The original is returned untouched when
 * nothing needs stripping; otherwise the new request takes over the body and signal.
 */
export function stripInternalRequestHeaders(request: Request, prefixes: readonly string[]): Request {
  const internal = internalHeaderNames(request.headers, prefixes)
  if (internal.length === 0) return request
  const headers = new Headers(request.headers)
  for (const name of internal) headers.delete(name)
  return new Request(request, { headers })
}

/** A client-supplied request id is used only when it is short and made of safe characters. */
export function isValidRequestId(value: string): boolean {
  if (value.length === 0 || value.length > REQUEST_ID_MAX) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    const safe =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 46 || code === 95 || code === 45
    if (!safe) return false
  }
  return true
}

/**
 * Canonical form for comparing addresses: an IPv4-mapped IPv6 address (`::ffff:10.0.0.9`, as Node
 * reports an IPv4 peer on a dual-stack socket) becomes its dotted IPv4 form, and IPv6 is lowercased.
 */
function normalizeAddress(address: string): string {
  const lower = address.trim().toLowerCase()
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)
  return mapped?.[1] ?? lower
}

function isTrustedProxy(trustProxy: ResolvedServerConfig['trustProxy'], remoteAddress: string | undefined): boolean {
  if (trustProxy === true) return true
  if (trustProxy === false || remoteAddress === undefined) return false
  const peer = normalizeAddress(remoteAddress)
  return trustProxy.some((proxy) => normalizeAddress(proxy) === peer)
}

/** The non-empty, trimmed comma-separated values of a forwarding header, in the order they were added. */
function forwardedHops(value: string | null): string[] {
  return (value ?? '')
    .split(',')
    .map((hop) => hop.trim())
    .filter((hop) => hop !== '')
}

/**
 * The socket peer, or the client behind a trusted proxy. Each proxy appends the address it received from,
 * so the right-most `X-Forwarded-For` hop that is not a listed proxy is the client; a client-supplied
 * leading value is never used. With `trustProxy: true` every hop is trusted, so the left-most hop is used.
 */
export function clientAddress(headers: Headers, trustProxy: ResolvedServerConfig['trustProxy'], remoteAddress: string | undefined): string | undefined {
  if (!isTrustedProxy(trustProxy, remoteAddress)) return remoteAddress
  const hops = forwardedHops(headers.get('x-forwarded-for'))
  if (hops.length === 0) return remoteAddress
  for (let index = hops.length - 1; index >= 0; index--) {
    if (!isTrustedProxy(trustProxy, hops[index])) return hops[index]
  }
  return hops[0]
}

/** HTTPS by URL, or by `X-Forwarded-Proto` from a trusted proxy (the value that proxy added; the left-most with `trustProxy: true`). */
export function isSecureRequest(
  url: URL,
  headers: Headers,
  trustProxy: ResolvedServerConfig['trustProxy'],
  remoteAddress: string | undefined,
): boolean {
  if (url.protocol === 'https:') return true
  if (!isTrustedProxy(trustProxy, remoteAddress)) return false
  const protos = forwardedHops(headers.get('x-forwarded-proto'))
  const nearest = trustProxy === true ? protos[0] : protos[protos.length - 1]
  return nearest?.toLowerCase() === 'https'
}

export interface FinalizeOptions {
  /** `ctx.response.headers`: applied when the returned response did not set the header itself. */
  readonly helperHeaders: Headers
  readonly security: Required<SecurityHeadersOptions>
  readonly secure: boolean
  readonly requestId: string
  /** HEAD request: keep status and headers, drop the body. */
  readonly head: boolean
  /** Extra headers that always apply (e.g. `Allow`, `Connection: close`). */
  readonly forced?: Headers
}

/**
 * Last step before sending: merges helper headers, security headers and `x-request-id`
 * (a header the handler set wins over a default), and never sends `x-powered-by`.
 * The body stream is passed through as is, never buffered.
 */
export function finalizeResponse(response: Response, options: FinalizeOptions): Response {
  const headers = new Headers(response.headers)

  for (const [name, value] of options.helperHeaders) {
    if (name === 'set-cookie') continue
    if (!headers.has(name)) headers.set(name, value)
  }
  for (const cookie of options.helperHeaders.getSetCookie()) headers.append('set-cookie', cookie)

  if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff')
  if (!headers.has('x-xss-protection')) headers.set('x-xss-protection', '0')
  const csp = options.security.contentSecurityPolicy
  if (csp !== false && !headers.has('content-security-policy')) headers.set('content-security-policy', csp)
  const frame = options.security.frameOptions
  if (frame !== false && !headers.has('x-frame-options')) headers.set('x-frame-options', frame)
  const referrer = options.security.referrerPolicy
  if (referrer !== false && !headers.has('referrer-policy')) headers.set('referrer-policy', referrer)
  const hsts = options.secure ? options.security.hsts : false
  if (hsts !== false && !headers.has('strict-transport-security')) headers.set('strict-transport-security', hsts)
  if (!headers.has('x-request-id')) headers.set('x-request-id', options.requestId)
  headers.delete('x-powered-by')
  if (options.forced !== undefined) {
    for (const [name, value] of options.forced) headers.set(name, value)
  }

  if (options.head) void response.body?.cancel()
  const finalized = new Response(options.head ? null : response.body, { status: response.status, statusText: response.statusText, headers })
  const raw = options.head ? undefined : rawBodyOf(response)
  return raw === undefined ? finalized : attachRawBody(finalized, raw)
}

/** Defaults applied to `ServerConfig`; see `ServerConfig` JSDoc for each value. */
export const SERVER_DEFAULTS = {
  host: '0.0.0.0',
  port: 3333,
  requestTimeout: 30_000,
  headersTimeout: 10_000,
  keepAliveTimeout: 5_000,
  bodyLimit: 1_048_576,
  internalHeaderPrefixes: ['x-factoria-'],
} as const satisfies Partial<ServerConfig>
