import { definePlugin } from '@factoria-js/core'
import type { PageCache, PageCacheOptions } from './contracts.ts'
import { assertPageCacheOptions, createPageCache } from './page-cache.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    pageCache: PageCache
  }
}

const pageCachePlugin = definePlugin<PageCacheOptions>({
  name: '@factoria-js/page-cache',
  requires: { plugins: ['@factoria-js/cache'] },
  register({ container, config, logger }) {
    // The store is resolved per use, so the cache plugin may boot after this one.
    container.singleton('pageCache', () => createPageCache(() => container.make('cache').store(config.store), config, logger))
  },
  boot({ container, extend }) {
    const service = container.make('pageCache')
    extend.middleware('pageCache', (ctx, next) => service.handle(ctx, next))
  },
})

/**
 * The `@factoria-js/page-cache` plugin: caches whole GET and HEAD responses on `@factoria-js/cache`, per user.
 * Binds `pageCache` (clear, forget, flushTag) and registers the named middleware `pageCache`
 * (`use: ['pageCache']`); use `cachePage({ ttlMs, tags })` for per-route settings. Requires the cache
 * plugin. Invalid options throw right here.
 */
export function pageCache(options: PageCacheOptions = {}) {
  assertPageCacheOptions(options)
  return pageCachePlugin(options)
}
