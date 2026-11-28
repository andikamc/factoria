import { currentContext, setActor } from '@factoria-js/core'
import type { Middleware } from '@factoria-js/http'
import type { ApiTokenInfo, AuthContext, Guard } from './contracts.ts'
import { AUTH_KEY, authOf, forbidden, unauthenticated } from './errors.ts'

/**
 * Middleware that authenticates the request with `guard`. On success `ctx.auth` is set; otherwise the
 * request ends with FCT_E093 (401). Put `session` before it when the guard reads the session.
 *
 * @param name Name shown in `ctx.auth.guard`. Default: the guard's kind.
 */
export function authenticate(guard: Guard, name: string = guard.kind): Middleware {
  return async (ctx, next) => {
    const result = await guard.authenticate(ctx)
    if (result === undefined) throw unauthenticated()
    const granted = new Set(result.abilities)
    const token: ApiTokenInfo | undefined = result.token
    const impersonator = result.impersonator
    const auth: AuthContext = Object.freeze({
      user: result.user,
      guard: name,
      ...(token === undefined ? {} : { token }),
      ...(impersonator === undefined ? {} : { impersonator }),
      can: (ability: string) => granted.has('*') || granted.has(ability),
      has: (ability: string) => granted.has(ability),
    })
    ctx.state[AUTH_KEY] = auth
    // While impersonating, audit trails (created_by, logs, queued jobs) record who really acts: the impersonator.
    if (impersonator !== undefined && currentContext() !== undefined) setActor({ id: impersonator.id, type: 'user' })
    return next()
  }
}

/**
 * Middleware that refuses (FCT_E094, 403) unless `ctx.auth.can(ability)`. Runs after an authenticating
 * middleware; with none it answers FCT_E093 instead, so a misordered route fails closed.
 *
 * `exact: true` checks `ctx.auth.has(ability)` instead, so a `*` grant does not pass.
 */
export function requireAbility(ability: string, options: { readonly exact?: boolean } = {}): Middleware {
  return (ctx, next) => {
    const auth = authOf(ctx)
    const allowed = options.exact === true ? auth.has(ability) : auth.can(ability)
    if (!allowed) throw forbidden(`This action needs the "${ability}" ability.`, { ability })
    return next()
  }
}

/**
 * Middleware that refuses (FCT_E094, 403) unless `ctx.auth` holds at least one of `abilities`. Runs after an
 * authenticating middleware; with none it answers FCT_E093 instead, so a misordered route fails closed.
 *
 * `exact: true` checks `ctx.auth.has(ability)` instead of `ctx.auth.can(ability)`, so a `*` grant does not pass.
 * An empty `abilities` list always refuses.
 */
export function requireAnyAbility(abilities: readonly string[], options: { readonly exact?: boolean } = {}): Middleware {
  const list = [...abilities]
  const exact = options.exact === true
  return (ctx, next) => {
    const auth = authOf(ctx)
    const allowed = list.some((ability) => (exact ? auth.has(ability) : auth.can(ability)))
    if (!allowed) {
      throw forbidden(
        list.length === 0 ? 'This action is forbidden.' : `This action needs one of these abilities: ${list.join(', ')}.`,
        { abilities: list },
      )
    }
    return next()
  }
}
