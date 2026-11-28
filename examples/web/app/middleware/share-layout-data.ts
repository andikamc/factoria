import type { Middleware } from '@factoria-js/http'
import config from '../../factoria.config.ts'

/**
 * Middleware runs around a route: before it (here) and, after `await next()`, on the response.
 * This one gives every page the data the layout needs, so controllers only pass their own.
 */
export const shareLayoutData: Middleware = (ctx, next) => {
  ctx.view.share('appName', config.name)
  return next()
}
