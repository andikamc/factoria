/**
 * Public contracts of `@factoria-js/access`: roles and permissions stored in the database.
 *
 * A *subject* (usually a user) holds *roles* and, directly, *permissions*. A role holds permissions too.
 * A subject has a permission when it was granted directly or through one of its roles. Everything is
 * scoped by a *guard* name (`web`, `api`), so the same user can be an admin on one and a guest on another.
 */
import type { AuthUser } from '@factoria-js/auth'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    /** The roles and permissions service of `@factoria-js/access`. */
    access: AccessService
  }
}

/** Something that holds roles and permissions: `{ type: 'user', id: 7 }`. Not tied to a model class. */
export interface Subject {
  /** What kind of thing it is, e.g. `user` or `team`. Letters, digits and `_ . : -`, at most 64 characters. */
  readonly type: string
  /** Its id; stored as text, so `7` and `'7'` are the same subject. At most 191 characters. */
  readonly id: string | number
}

/** Options of the `access()` plugin and of `createAccess()`. */
export interface AccessOptions {
  /** The guard used when a call names none. Default `web`. */
  readonly guard?: string
  /** The `type` of the subject made from an auth user (`access.subject(user)`). Default `user`. */
  readonly subjectType?: string
}

/** Picks the guard (and optional scope) of one call. */
export interface AccessScope {
  /** Default: the guard of the service (`AccessOptions.guard`). */
  readonly guard?: string
  /**
   * Optional grant/check scope (e.g. `'org:1'`, `'project:42'`). Requires `accessScopeMigration()`.
   * A grant with a scope applies only to checks with the same scope; an unscoped grant keeps applying everywhere.
   */
  readonly scope?: string
}

/** Options of a permission check (`AccessService.hasPermission`). */
export interface AccessCheckOptions extends AccessScope {
  /** Whether `*` satisfies the check. Default `true`. Set `false` to require the named permission itself. */
  readonly wildcard?: boolean
}

/** A role or a permission as stored. */
export interface AccessRecord {
  /** Database id. */
  readonly id: number
  /** The name, unique per guard. */
  readonly name: string
  /** The guard it belongs to. */
  readonly guard: string
}

/** A stored role. */
export type AccessRole = AccessRecord

/** A stored permission. */
export type AccessPermission = AccessRecord

/** Everything one subject holds under one guard (and optional scope). */
export interface AccessGrants {
  /** Whose grants these are. */
  readonly subject: Subject
  /** The guard they were read for. */
  readonly guard: string
  /** The scope they were read for, when `grantsOf()` was called with one. */
  readonly scope?: string
  /** Role names, sorted, without duplicates. */
  readonly roles: readonly string[]
  /** Permission names held directly or through a role, sorted, without duplicates. May contain `*`. */
  readonly permissions: readonly string[]
}

/** One or several names. */
export type Names = string | readonly string[]

/**
 * The service bound as `'access'`. Names are validated (FCT_E042 for a bad one). Granting something that does
 * not exist throws FCT_E073; revoking it just returns `false`. Every grant is idempotent.
 */
export interface AccessService {
  /** The guard used when a call names none. */
  readonly guard: string
  /** The subject of an auth user: `{ type: subjectType, id: user.id }`. */
  subject(user: AuthUser): Subject

  /** Creates the role, or returns the one that exists. */
  createRole(name: string, scope?: AccessScope): Promise<AccessRole>
  /** Creates the permission, or returns the one that exists. `*` (everything) is a valid permission name. */
  createPermission(name: string, scope?: AccessScope): Promise<AccessPermission>

  /** Gives a role one or several permissions. Both must exist and share the guard. */
  givePermissionToRole(role: string, permissions: Names, scope?: AccessScope): Promise<void>
  /** Takes a permission away from a role. `false` when the role did not have it. */
  revokePermissionFromRole(role: string, permission: string, scope?: AccessScope): Promise<boolean>

  /** Gives the subject one or several roles. The roles must exist. */
  assignRole(subject: Subject, roles: Names, scope?: AccessScope): Promise<void>
  /** Takes a role away from the subject. `false` when the subject did not have it. */
  removeRole(subject: Subject, role: string, scope?: AccessScope): Promise<boolean>
  /** Makes the roles of the subject under this guard exactly `roles` (empty removes them all). One transaction. */
  syncRoles(subject: Subject, roles: readonly string[], scope?: AccessScope): Promise<void>

  /** Grants the subject one or several permissions directly. The permissions must exist. */
  givePermissionTo(subject: Subject, permissions: Names, scope?: AccessScope): Promise<void>
  /** Takes a direct permission away. `false` when it was not granted directly (a role may still give it). */
  revokePermissionTo(subject: Subject, permission: string, scope?: AccessScope): Promise<boolean>

  /** True when the subject has this role. */
  hasRole(subject: Subject, role: string, scope?: AccessScope): Promise<boolean>
  /** True when the subject has at least one of the roles. An empty list is `false`. */
  hasAnyRole(subject: Subject, roles: readonly string[], scope?: AccessScope): Promise<boolean>
  /** True when the subject has every role. An empty list is `false` (fails closed). */
  hasAllRoles(subject: Subject, roles: readonly string[], scope?: AccessScope): Promise<boolean>
  /** True when the permission was granted directly or through a role, or (unless `wildcard: false`) the subject holds `*`. */
  hasPermission(subject: Subject, permission: string, scope?: AccessCheckOptions): Promise<boolean>

  /** Permission names the subject holds, directly or through roles, sorted. May contain `*`. */
  permissionsOf(subject: Subject, scope?: AccessScope): Promise<readonly string[]>
  /** Role names of the subject, sorted. */
  rolesOf(subject: Subject, scope?: AccessScope): Promise<readonly string[]>
  /** Roles and permissions in one round of queries (three, run in parallel). */
  grantsOf(subject: Subject, scope?: AccessScope): Promise<AccessGrants>
}
