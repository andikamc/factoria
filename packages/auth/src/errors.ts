import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { AuthContext } from './contracts.ts'

/** Where the `auth` middleware leaves the caller; read through `authOf()` / `ctx.auth`. */
export const AUTH_KEY = 'factoria.auth'

/** FCT_E093 (401). */
export const unauthenticated = (message = 'Authentication is required.'): FactoriaError => new FactoriaError('FCT_E093', message, { expose: true })

/** FCT_E094 (403). `meta` goes to the logs, never to the client. */
export const forbidden = (message: string, meta?: Readonly<Record<string, unknown>>): FactoriaError =>
  new FactoriaError('FCT_E094', message, { expose: true, ...(meta === undefined ? {} : { meta }) })

/** FCT_E095 (400). The client only learns that sign-in failed; `reason` is for the logs. */
export const signInFailed = (reason: string, cause?: unknown): FactoriaError =>
  new FactoriaError('FCT_E095', 'Sign-in failed. Start the sign-in again.', { expose: true, meta: { reason }, ...(cause === undefined ? {} : { cause }) })

/** `ctx.auth`, or FCT_E093 when no `auth` middleware ran for this request. */
export function authOf(ctx: HttpContext): AuthContext {
  const auth = ctx.state[AUTH_KEY] as AuthContext | undefined
  if (auth === undefined) throw unauthenticated('Authentication is required: this route has no authenticated user.')
  return auth
}
