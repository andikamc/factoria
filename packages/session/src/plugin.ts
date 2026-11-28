import { definePlugin } from '@factoria-js/core'
import type { SessionOptions } from './contracts.ts'
import { createSessionMiddleware, sessionOf } from './middleware.ts'

const sessionPlugin = definePlugin<SessionOptions>({
  name: '@factoria-js/session',
  boot({ container, extend, config, logger }) {
    // The database is resolved lazily, per request, so a memory-store app needs no 'db' binding.
    extend.middleware('session', createSessionMiddleware(config, () => container.make('db'), logger))
    extend.context('session', (ctx) => sessionOf(ctx))
  },
})

/**
 * The `@factoria-js/session` plugin. Registers the named middleware `session` (use it as `use: ['session']`
 * on a route or group, or list it in the global `middleware`) and the lazy `ctx.session`.
 *
 * Defaults: database store, cookie `fct_session` with `Secure; HttpOnly; SameSite=Lax; Path=/`, 2 hour lifetime.
 */
export function session(options: SessionOptions = {}) {
  return sessionPlugin(options)
}
