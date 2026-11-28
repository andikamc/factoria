import type { Container } from '@factoria-js/core'
import type { CacheManager } from '@factoria-js/cache'
import type { GraphqlOptions, RateLimit, RateLimitCounter } from './contracts.ts'

/** A fixed-window counter in process memory: the fallback when no `rateLimitStore` or `'cache'` binding exists. */
export function createMemoryCounter(now: () => number = Date.now): RateLimitCounter {
  const windows = new Map<string, { count: number; expiresAt: number }>()
  return {
    increment(key, by = 1, ttlMs = 60_000) {
      const at = now()
      if (windows.size > 10_000) {
        for (const [name, entry] of windows) if (entry.expiresAt <= at) windows.delete(name)
      }
      let entry = windows.get(key)
      if (entry === undefined || entry.expiresAt <= at) {
        entry = { count: 0, expiresAt: at + ttlMs }
        windows.set(key, entry)
      }
      entry.count += by
      return Promise.resolve(entry.count)
    },
  }
}

let fallback: RateLimitCounter | undefined

/** Picks the counter: the explicit option, then the container's `'cache'` binding, then process memory. */
export function resolveRateCounter(options: GraphqlOptions, container: Container): RateLimitCounter {
  if (options.rateLimitStore !== undefined) return options.rateLimitStore
  if (container.has('cache')) {
    const cache: CacheManager = container.make('cache')
    return cache
  }
  fallback ??= createMemoryCounter()
  return fallback
}

/**
 * Counts one hit per touched object type that has a limit and returns the first type over its limit,
 * or `undefined`. Requests without a client address (in-process) share the `local` bucket.
 */
export async function checkRateLimits(
  counter: RateLimitCounter,
  limits: Readonly<Record<string, RateLimit>>,
  types: ReadonlySet<string>,
  clientIp: string | undefined,
): Promise<{ readonly type: string; readonly limit: number; readonly windowMs: number } | undefined> {
  for (const type of types) {
    const limit = Object.hasOwn(limits, type) ? limits[type] : undefined
    if (limit === undefined) continue
    const count = await counter.increment(`graphql:rate:${type}:${clientIp ?? 'local'}`, 1, limit.windowMs)
    if (count > limit.limit) return { type, limit: limit.limit, windowMs: limit.windowMs }
  }
  return undefined
}
