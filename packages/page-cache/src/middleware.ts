import { inject } from '@factoria-js/core'
import type { Middleware } from '@factoria-js/http'
import type { PageCacheRouteOptions } from './contracts.ts'
import { assertRouteOptions } from './page-cache.ts'

/**
 * Middleware that caches the page of one route, with its own TTL and tags: `use: [cachePage({ ttlMs: 60_000, tags: ['posts'] })]`.
 * It needs the `pageCache()` plugin, whose options are the defaults of every field not set here. The
 * named middleware `pageCache` is the same thing with no route options. Invalid options throw right here.
 */
export function cachePage(options: PageCacheRouteOptions = {}): Middleware {
  assertRouteOptions(options)
  return (ctx, next) => inject('pageCache').handle(ctx, next, options)
}
