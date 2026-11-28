import { authOf } from '@factoria-js/auth'
import type { ApiTokenInfo } from '@factoria-js/auth'
import { FactoriaError, inject } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Middleware } from '@factoria-js/http'
import type { AccessGrants, Names } from './contracts.ts'
import { effectivePermissions, grantsFor } from './request.ts'
import { guardName, nameList, permissionName, roleName, scopeName } from './validate.ts'

/** Options for {@link requireRole}. */
export interface RequireRoleOptions {
  /**
   * Optional access scope, or a function resolving it from the request context.
   * Grants with a scope apply only when the check resolves the same scope; unscoped grants apply everywhere.
   */
  readonly scope?: string | ((ctx: HttpContext) => string | undefined)
}

/** Options for {@link requirePermission}. */
export interface RequirePermissionOptions extends RequireRoleOptions {
  /**
   * Whether `*` satisfies the check. Default `true`. Set `false` to require one of the named permissions
   * explicitly (a `*` grant on the user or role is refused).
   */
  readonly wildcard?: boolean
}

/** An RFC 9457 `application/problem+json` response for a framework error. */
function problem(ctx: HttpContext, error: FactoriaError): Response {
  return new Response(JSON.stringify(error.toProblem(ctx.requestId)), { status: error.status, headers: { 'content-type': 'application/problem+json' } })
}

const unauthenticated = (ctx: HttpContext): Response => problem(ctx, new FactoriaError('FCT_E093', 'Authentication is required.', { expose: true }))

function refused(ctx: HttpContext, kind: 'role' | 'permission', names: readonly string[]): Response {
  const wanted = names.map((name) => `"${name}"`).join(' or ')
  return problem(ctx, new FactoriaError('FCT_E094', `This action needs the ${wanted} ${kind}.`, { expose: true, meta: { kind, names } }))
}

type Test = (grants: AccessGrants, token: ApiTokenInfo | undefined) => boolean

function isOptionsObject(value: unknown): value is RequirePermissionOptions {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseMiddlewareArgs<O extends RequireRoleOptions>(
  args: readonly unknown[],
  check: (value: unknown, field?: string) => string,
  field: string,
): { readonly names: readonly string[]; readonly options: O } {
  const last = args.at(-1)
  const hasOptions = isOptionsObject(last)
  const options = (hasOptions ? last : {}) as O
  const rawNames = hasOptions ? args.slice(0, -1) : args
  const flat: readonly unknown[] = rawNames.length === 1 && Array.isArray(rawNames[0]) ? (rawNames[0] as readonly unknown[]) : rawNames
  const names = nameList(flat as Names, check, field)
  if (typeof options.scope === 'string') scopeName(options.scope)
  return { names, options }
}

/** The shared gate: 401 without a user, 403 unless `holds` says yes. Anything unexpected about the guard or scope refuses. */
function gate(kind: 'role' | 'permission', names: readonly string[], scopeOption: RequireRoleOptions['scope'], holds: Test): Middleware {
  return async (ctx, next) => {
    let auth
    try {
      auth = authOf(ctx)
    } catch {
      return unauthenticated(ctx)
    }
    let guard: string
    let scope: string | undefined
    try {
      guard = guardName(auth.guard)
      const rawScope = typeof scopeOption === 'function' ? scopeOption(ctx) : scopeOption
      scope = rawScope === undefined ? undefined : scopeName(rawScope)
    } catch {
      return refused(ctx, kind, names)
    }
    const grants = await grantsFor(ctx, inject('access'), auth.user, guard, scope)
    return holds(grants, auth.token) ? next() : refused(ctx, kind, names)
  }
}

/**
 * Route middleware: the caller must have at least one of `roles` under the guard of `ctx.auth`.
 * Use it after the auth middleware: `use: ['session', 'auth', requireRole('admin', 'editor')]`.
 * No authenticated user is FCT_E093 (401); a missing role is FCT_E094 (403). Needs the `access()` plugin.
 * Bad names or static scopes throw when the route is defined, not per request.
 */
export function requireRole(roles: Names, options?: RequireRoleOptions): Middleware
/** Route middleware requiring at least one of `roles`, with trailing {@link RequireRoleOptions}. */
export function requireRole(...args: readonly [...string[], RequireRoleOptions]): Middleware
/** Route middleware requiring at least one of `roles`. */
export function requireRole(...roles: readonly string[]): Middleware
export function requireRole(...args: readonly unknown[]): Middleware {
  const { names, options } = parseMiddlewareArgs<RequireRoleOptions>(args, roleName, 'roles')
  return gate('role', names, options.scope, (grants) => names.some((name) => grants.roles.includes(name)))
}

/**
 * Route middleware: the caller must hold at least one of `permissions` (directly or through a role), or `*`
 * (unless `wildcard: false`), under the guard of `ctx.auth`. For an API token, only the permissions the token
 * lists count. No authenticated user is FCT_E093 (401); a missing permission is FCT_E094 (403).
 * Needs the `access()` plugin. Bad names or static scopes throw when the route is defined, not per request.
 */
export function requirePermission(permissions: Names, options?: RequirePermissionOptions): Middleware
/** Route middleware requiring at least one of `permissions`, with trailing {@link RequirePermissionOptions}. */
export function requirePermission(...args: readonly [...string[], RequirePermissionOptions]): Middleware
/** Route middleware requiring at least one of `permissions`. */
export function requirePermission(...permissions: readonly string[]): Middleware
export function requirePermission(...args: readonly unknown[]): Middleware {
  const { names, options } = parseMiddlewareArgs<RequirePermissionOptions>(args, permissionName, 'permissions')
  const allowWildcard = options.wildcard ?? true
  const concrete = allowWildcard ? names : names.filter((name) => name !== '*')
  return gate('permission', names, options.scope, (grants, token) => {
    const held = effectivePermissions(grants.permissions, token, allowWildcard)
    return (allowWildcard && held.includes('*')) || concrete.some((name) => held.includes(name))
  })
}
