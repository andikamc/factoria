import { createHash } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { CacheStore } from '@factoria-js/cache/contracts'
import type { AttemptLimiter, AttemptLimiterOptions, AttemptStatus } from './contracts.ts'

const keyHash = (key: string): string => createHash('sha256').update(key).digest('hex')

/**
 * Failed attempts per key in fixed or first-failure windows, counted with the cache's atomic `increment` like `rateLimit`.
 * Keys are SHA-256 hashed before they reach the cache, so an e-mail address is never stored in clear.
 */
export function attemptLimiter(options: AttemptLimiterOptions): AttemptLimiter {
  const { limit, windowMs, name } = options
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowMs) || windowMs < 1) {
    throw new FactoriaError('FCT_E024', '[@factoria-js/security] Invalid attemptLimiter options: limit and windowMs must be positive integers.')
  }
  const windowMode = options.windowMode ?? 'fixed'
  if (windowMode !== 'fixed' && windowMode !== 'first-failure') {
    throw new FactoriaError('FCT_E024', '[@factoria-js/security] Invalid attemptLimiter options: windowMode must be "fixed" or "first-failure".')
  }
  const source = options.cache
  const store = (): CacheStore => (typeof source === 'function' ? source() : source)

  if (windowMode === 'first-failure') {
    const countKey = (key: string): string => `attempts:${name}:${keyHash(key)}`
    const untilKey = (key: string): string => `attempts:${name}:${keyHash(key)}:until`

    return {
      async check(key) {
        const now = Date.now()
        const count = Number((await store().get(countKey(key))) ?? 0)
        if (count <= 0) return { blocked: false, remaining: limit, retryAfterMs: 0 }
        const blocked = count >= limit
        if (!blocked) return { blocked: false, remaining: Math.max(0, limit - count), retryAfterMs: 0 }
        const until = Number((await store().get<number>(untilKey(key))) ?? now + windowMs)
        return { blocked: true, remaining: 0, retryAfterMs: Math.max(0, until - now) }
      },

      async fail(key) {
        const now = Date.now()
        const count = await store().increment(countKey(key), 1, windowMs)
        let until: number
        if (count === 1) {
          until = now + windowMs
          await store().put(untilKey(key), until, windowMs)
        } else {
          until = Number((await store().get<number>(untilKey(key))) ?? now + windowMs)
        }
        const blocked = count >= limit
        return { blocked, remaining: Math.max(0, limit - count), retryAfterMs: blocked ? Math.max(0, until - now) : 0 }
      },

      async clear(key) {
        await Promise.all([store().forget(countKey(key)), store().forget(untilKey(key))])
      },
    }
  }

  // The window index is part of the key, so a new window starts from zero without any reset.
  const counterKey = (key: string, window: number): string => `attempts:${name}:${keyHash(key)}:${window}`

  const statusOf = (count: number, now: number): AttemptStatus => {
    const blocked = count >= limit
    const windowEnd = (Math.floor(now / windowMs) + 1) * windowMs
    return { blocked, remaining: Math.max(0, limit - count), retryAfterMs: blocked ? windowEnd - now : 0 }
  }

  return {
    async check(key) {
      const now = Date.now()
      const count = Number((await store().get(counterKey(key, Math.floor(now / windowMs)))) ?? 0)
      return statusOf(count, now)
    },

    async fail(key) {
      const now = Date.now()
      // TTL = one window, so the counter expires with the window it counts.
      const count = await store().increment(counterKey(key, Math.floor(now / windowMs)), 1, windowMs)
      return statusOf(count, now)
    },

    async clear(key) {
      await store().forget(counterKey(key, Math.floor(Date.now() / windowMs)))
    },
  }
}
