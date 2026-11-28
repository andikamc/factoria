import { definePlugin } from '@factoria-js/core'
import type { Container } from '@factoria-js/core'
import type { CacheConfig, CacheManager } from './contracts.ts'
import { createCacheManager } from './manager.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    cache: CacheManager
  }
}

const cachePlugin = definePlugin<CacheConfig | ((container: Container) => CacheConfig)>({
  name: '@factoria-js/cache',
  register({ container, config }) {
    // A singleton with Symbol.asyncDispose: the container closes every opened store at shutdown.
    container.singleton('cache', () => {
      const resolved = typeof config === 'function' ? config(container) : config
      const manager = createCacheManager(resolved)
      return Object.assign(manager, { [Symbol.asyncDispose]: () => manager.close?.() ?? Promise.resolve() })
    })
  },
})

/**
 * The `@factoria-js/cache` plugin: binds `'cache'` (the {@link CacheManager}); stores open on first use.
 * A function config is called once, when `'cache'` is first resolved, so it can reach other bindings (such as `'db'`).
 */
export function cache(config: CacheConfig | ((container: Container) => CacheConfig)) {
  return cachePlugin(config)
}
