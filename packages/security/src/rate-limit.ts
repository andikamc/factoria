import { createHash } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { CacheStore } from '@factoria-js/cache/contracts'
import type { RateLimitOptions } from './contracts.ts'
import { withHeaders } from './util.ts'
import type { Middleware } from './util.ts'

/**
 * Per client by default: `ctx.clientIp` is the socket peer, or the first `X-Forwarded-For` hop only
 * when the server's `trustProxy` trusts that peer. One shared bucket would let one client use up
 * everyone's quota, and reading `X-Forwarded-For` here directly would let clients pick their bucket.
 * In-process requests (no socket) share the `'local'` bucket.
 */
function defaultKey(ctx: HttpContext): string {
  return ctx.clientIp ?? 'local'
}

/**
 * Built-in key builders for {@link rateLimit}.
 */
export const rateLimitKey = {
  /**
   * Keys requests by a SHA-256 digest of the first present (non-empty) credential header in `headers`,
   * falling back to `ctx.clientIp ?? 'local'` when none is present. Never stores or returns the raw credential.
   */
  headerOrIp(headers: readonly string[] = ['authorization']): (ctx: HttpContext) => string {
    const names = [...headers]
    return (ctx: HttpContext): string => {
      for (const name of names) {
        const value = ctx.headers.get(name)
        if (value !== null && value.trim() !== '') {
          const digest = createHash('sha256').update(value, 'utf8').digest('hex')
          return `header:${digest}`
        }
      }
      return ctx.clientIp ?? 'local'
    }
  },
} as const

/**
 * Fixed-window rate limiter on a cache store's atomic `increment`, so the count is
 * shared by every process using the same store (database store, not the memory store).
 *
 * Over the limit it answers 429 FCT_E092 with `Retry-After` in seconds. If the store fails the
 * request is let through and the failure is logged: a broken cache must not take the API down.
 */
export function rateLimit(options: RateLimitOptions): Middleware {
  const { limit, windowMs } = options
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowMs) || windowMs < 1) {
    throw new FactoriaError('FCT_E024', '[@factoria-js/security] Invalid rateLimit options: limit and windowMs must be positive integers.')
  }
  if (options.cache === undefined) {
    throw new FactoriaError('FCT_E024', '[@factoria-js/security] Invalid rateLimit options: pass cache (a store, or a function returning one), or use the security() plugin.')
  }
  const source = options.cache
  const store = (): CacheStore => (typeof source === 'function' ? source() : source)
  const name = options.name ?? 'default'
  const keyOf = options.key ?? defaultKey

  return async (ctx, next) => {
    const now = Date.now()
    const window = Math.floor(now / windowMs)
    let count: number
    try {
      // TTL = one full window, so the key outlives the window it counts.
      count = await store().increment(`ratelimit:${name}:${keyOf(ctx)}:${window}`, 1, windowMs)
    } catch (error) {
      options.logger?.warn('rateLimit: the cache store failed; letting the request through', { error: error instanceof Error ? error.message : String(error) })
      return next()
    }
    const resetSeconds = Math.max(1, Math.ceil(((window + 1) * windowMs - now) / 1000))
    const policy = `"${name}";q=${limit};w=${Math.ceil(windowMs / 1000)}`

    if (count > limit) {
      const headers: Record<string, string> = { 'retry-after': String(resetSeconds) }
      if (options.experimentalHeaders === true) {
        headers['ratelimit'] = `"${name}";r=0;t=${resetSeconds}`
        headers['ratelimit-policy'] = policy
      }
      throw new FactoriaError('FCT_E092', `Too many requests: ${limit} per ${windowMs} ms. Retry in ${resetSeconds} s.`, {
        status: 429,
        expose: true,
        meta: { limit, retryAfter: resetSeconds, headers },
      })
    }

    const response = await next()
    if (options.experimentalHeaders !== true) return response
    return withHeaders(response, (headers) => {
      headers.set('ratelimit', `"${name}";r=${limit - count};t=${resetSeconds}`)
      headers.set('ratelimit-policy', policy)
    })
  }
}
