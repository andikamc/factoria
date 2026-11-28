import type { Guard } from '@factoria-js/auth'
import { inject } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { AccessService } from './contracts.ts'
import { grantsFor } from './request.ts'
import { guardName } from './validate.ts'

/** Options of {@link accessGuard}. */
export interface AccessGuardOptions {
  /** The access guard whose roles and permissions are merged. Use the key the guard has in `auth({ guards })`. */
  readonly guard: string
  /** Default: the `'access'` binding of the app. */
  readonly access?: AccessService
}

/**
 * Wraps an auth guard so `ctx.auth.can('posts.edit')` honours the database permissions of the user.
 *
 * Why a wrapper: the `abilities` option of `sessionGuard` is synchronous and is read while the user is being
 * authenticated, so it cannot query a database. `Guard.authenticate` is async: the wrapper authenticates with the
 * inner guard, loads the user's grants (cached for the request, shared with `requireRole` and `requirePermission`)
 * and returns the abilities of the inner guard plus the user's permissions. `*` keeps its meaning.
 *
 * An API token is left alone: its own abilities decide `can()`, and nothing is loaded until a middleware asks.
 *
 * ```ts
 * auth({ guards: { web: accessGuard(sessionGuard({ provider }), { guard: 'web' }) }, default: 'web' })
 * ```
 */
export function accessGuard<G extends Guard>(inner: G, options: AccessGuardOptions): G {
  const guard = guardName(options.guard)
  return Object.create(inner, {
    authenticate: {
      enumerable: true,
      configurable: true,
      writable: true,
      value: async (ctx: HttpContext) => {
        const result = await inner.authenticate(ctx)
        if (result === undefined || result.token !== undefined) return result
        const grants = await grantsFor(ctx, options.access ?? inject('access'), result.user, guard)
        return { ...result, abilities: [...new Set([...result.abilities, ...grants.permissions])] }
      },
    },
  }) as G
}
