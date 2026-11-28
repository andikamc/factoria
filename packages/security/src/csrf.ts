import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { CsrfOptions } from './contracts.ts'
import { addVary, problem, withHeaders } from './util.ts'
import type { Middleware } from './util.ts'

/** Name of the cookie holding the per-browser random value the form token is derived from. */
export const CSRF_COOKIE = '__Host-fct-csrf'

/** Name of the urlencoded form field that carries the token. */
const FORM_FIELD = '_csrf'
const STATE_TOKEN = 'csrf.token'
const STATE_ISSUED = 'csrf.issued'
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const SIMPLE_TYPES = ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']
const VALUE_PATTERN = /^[A-Za-z0-9_-]{43}$/

function readCookie(header: string | null, name: string): string | undefined {
  if (header === null) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

function mediaType(headers: Headers): string {
  return (headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** The `_csrf` field of a form body: the parsed body when the kernel read it, else a clone of the request. */
async function formField(ctx: HttpContext): Promise<string | undefined> {
  const body = ctx.body
  if (typeof body === 'object' && body !== null && FORM_FIELD in body) {
    const field = (body as Record<string, unknown>)[FORM_FIELD]
    return typeof field === 'string' ? field : undefined
  }
  if (mediaType(ctx.headers) !== 'application/x-www-form-urlencoded') return undefined
  try {
    // A clone, so the body the kernel parses later is untouched.
    return new URLSearchParams(await ctx.request.clone().text()).get(FORM_FIELD) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * The form token for this request: an HMAC of the browser's random cookie value. Put it in a hidden
 * `_csrf` field or send it as `x-csrf-token`. Calling it makes the middleware set the cookie.
 * Only works on routes that use the `csrf` middleware.
 */
export function csrfToken(ctx: Pick<HttpContext, 'state'>): string {
  const make = ctx.state[STATE_TOKEN]
  if (typeof make !== 'function') throw new Error('csrfToken() needs the csrf middleware on this route: add use: [\'csrf\'].')
  ctx.state[STATE_ISSUED] = true
  return (make as () => string)()
}

/**
 * CSRF guard from Fetch Metadata, `Origin`, and an optional form token.
 *
 * State-changing requests (anything but GET, HEAD, OPTIONS) are checked in this order:
 * 1. `api: true` and a `POST` with a simple content type → rejected.
 * 2. `Sec-Fetch-Site` `same-origin`/`none` → allowed; `same-site`/`cross-site` → rejected unless `Origin` is in `allowOrigins`/`trustedOrigins`.
 * 3. Without it, `Origin` must be this server's origin (`ctx.url.origin`), a trusted origin or an allowed one.
 * 4. With neither header, a valid form token (`x-csrf-token` header or `_csrf` field) is required.
 *
 * Every response gets `Vary: Sec-Fetch-Site, Origin`. A rejection is FCT_E091 (403).
 */
export function csrf(options: CsrfOptions = {}): Middleware {
  const key = options.secret ?? randomBytes(32).toString('hex')
  const allowed = new Set([...(options.allowOrigins ?? []), ...(options.trustedOrigins ?? [])])
  const trusted = new Set(options.trustedOrigins ?? [])
  const sign = (value: string): string => createHmac('sha256', key).update(value).digest('base64url')

  async function check(ctx: HttpContext, cookie: string | undefined): Promise<string | undefined> {
    if (options.api === true && ctx.method === 'POST' && SIMPLE_TYPES.includes(mediaType(ctx.headers))) return 'simple-content-type'
    const site = ctx.headers.get('sec-fetch-site')
    const origin = ctx.headers.get('origin')
    if (site !== null) {
      if (site === 'same-origin' || site === 'none') return undefined
      return origin !== null && allowed.has(origin) ? undefined : `sec-fetch-site-${site}`
    }
    if (origin !== null) return origin === ctx.url.origin || trusted.has(origin) || allowed.has(origin) ? undefined : 'origin-mismatch'
    if (cookie === undefined) return 'missing-token'
    const sent = ctx.headers.get('x-csrf-token') ?? (await formField(ctx))
    return sent !== undefined && equal(sent, sign(cookie)) ? undefined : 'missing-token'
  }

  return async (ctx, next) => {
    const cookie = readCookie(ctx.headers.get('cookie'), CSRF_COOKIE)
    const valid = cookie !== undefined && VALUE_PATTERN.test(cookie) ? cookie : undefined
    const value = valid ?? randomBytes(32).toString('base64url')
    ctx.state[STATE_TOKEN] = () => sign(value)

    if (!SAFE_METHODS.has(ctx.method)) {
      const reason = await check(ctx, valid)
      if (reason !== undefined) {
        if (options.mode === 'log') {
          options.logger?.warn('csrf: request would be rejected (log mode)', { reason, method: ctx.method, path: ctx.url.pathname, origin: ctx.headers.get('origin'), requestId: ctx.requestId })
        } else {
          const error = new FactoriaError('FCT_E091', 'The request was rejected by the cross-site request guard.', { meta: { reason } })
          return problem(ctx, error, { vary: 'Sec-Fetch-Site, Origin' })
        }
      }
    }

    const response = await next()
    const setCookie = valid === undefined && ctx.state[STATE_ISSUED] === true
    return withHeaders(response, (headers) => {
      addVary(headers, 'Sec-Fetch-Site', 'Origin')
      if (setCookie) headers.append('set-cookie', `${CSRF_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax`)
    })
  }
}
