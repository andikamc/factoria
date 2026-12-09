import { definePlugin } from '@factoria-js/core'
import type { PluginDefinition } from '@factoria-js/core'
import { assertCorsOptions, cors, corsErrorHeaders, corsPreflight } from './cors.ts'
import type { SecurityOptions } from './contracts.ts'
import { csrf } from './csrf.ts'
import { rateLimit } from './rate-limit.ts'

function definition(requiresCache: boolean): PluginDefinition<SecurityOptions> {
  return {
    name: '@factoria-js/security',
    ...(requiresCache ? { requires: { plugins: ['@factoria-js/cache'] } } : {}),
    boot({ container, extend, hooks, config, logger }) {
      extend.middleware('csrf', csrf({ logger, ...config.csrf }))
      extend.middleware('cors', cors(config.cors ?? { origins: [] }))
      if (config.cors !== undefined) {
        // The router has no OPTIONS routes, so preflights are answered before routing.
        const preflight = corsPreflight(config.cors)
        hooks.intercept('http:request', (ctx) => preflight(ctx))
        if (config.cors.applyOnError === true) {
          // Errors thrown before the cors middleware returns never pass through it, so the kernel's response filter adds the headers.
          const errorHeaders = corsErrorHeaders(config.cors)
          hooks.filter('http:response', (response, ctx) => errorHeaders(response, ctx))
        }
      }
      const limits = config.rateLimit
      if (limits !== undefined) {
        // Resolved per request, so the cache plugin may boot after this one.
        extend.middleware('rateLimit', rateLimit({ logger, ...limits, cache: () => container.make('cache').store(limits.store) }))
      }
    },
  }
}

const plain = definePlugin<SecurityOptions>(definition(false))
const withCache = definePlugin<SecurityOptions>(definition(true))

/**
 * The `@factoria-js/security` plugin. Registers the named middleware `csrf` and `cors` (use them with
 * `use: ['csrf']`) and, when `rateLimit` is given, `rateLimit` backed by the `@factoria-js/cache`
 * plugin, which is then required. Invalid options (e.g. `*` with credentials) throw right here.
 */
export function security(options: SecurityOptions = {}) {
  if (options.cors !== undefined) assertCorsOptions(options.cors)
  if (options.rateLimit !== undefined) {
    const { limit, windowMs } = options.rateLimit
    // Same checks as rateLimit(), minus the cache which the plugin supplies.
    rateLimit({ limit, windowMs, cache: { } as never })
  }
  return (options.rateLimit === undefined ? plain : withCache)(options)
}
