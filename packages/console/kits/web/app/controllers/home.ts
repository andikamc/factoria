import type { HttpContext } from '@factoria-js/core'

/** A plain handler: a function from the request context to a response. Use one when a controller is too much. */
export function home(ctx: HttpContext): Promise<Response> {
  return ctx.view.render('home', { title: 'Welcome' })
}
