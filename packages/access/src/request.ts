import type { ApiTokenInfo, AuthUser } from '@factoria-js/auth'
import type { HttpContext } from '@factoria-js/core'
import type { AccessGrants, AccessService } from './contracts.ts'

const GRANTS_KEY = 'factoria.access.grants'

/**
 * The grants of `user` under `guard` (and optional `scope`), loaded once per request: the result (a promise,
 * so concurrent callers share the one load) is kept in `ctx.state`. A different user, guard or scope is a
 * different entry.
 */
export function grantsFor(ctx: HttpContext, access: AccessService, user: AuthUser, guard: string, scope?: string): Promise<AccessGrants> {
  const subject = access.subject(user)
  const key = `${guard}\u0000${scope ?? ''}\u0000${subject.type}\u0000${String(subject.id)}`
  const cache = (ctx.state[GRANTS_KEY] ??= new Map<string, Promise<AccessGrants>>()) as Map<string, Promise<AccessGrants>>
  let found = cache.get(key)
  if (found === undefined) {
    found = access.grantsOf(subject, scope === undefined ? { guard } : { guard, scope })
    cache.set(key, found)
  }
  return found
}

/**
 * Permissions that count for this request. An API token only narrows: a token limited to `['posts.edit']` never
 * adds to what the user holds, and never lets the user do more than the token lists. A token with `*` changes nothing.
 * When `allowWildcard` is `false`, a user's `*` grant is not expanded to satisfy the token's abilities.
 */
export function effectivePermissions(permissions: readonly string[], token: ApiTokenInfo | undefined, allowWildcard = true): readonly string[] {
  if (token === undefined || token.abilities.includes('*')) return permissions
  if (allowWildcard && permissions.includes('*')) return token.abilities
  return permissions.filter((permission) => token.abilities.includes(permission))
}
