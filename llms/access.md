# @factoria-js/access

- **Version**: `1.1.0`
- **Directory**: `packages/access`
- **Description**: Factoria access: database-backed roles and permissions with guards, route middleware and ctx.auth.can (inspired by spatie/laravel-permission)

## README

# @factoria-js/access

Roles and permissions stored in your database, for `@factoria-js/auth`:

- **Roles and permissions.** A role holds permissions. A user holds roles and, if you want, permissions directly.
- **Route middleware.** `requireRole('admin')` and `requirePermission('posts.edit')` in a route's `use` list.
- **`ctx.auth.can('posts.edit')`** honours the database, through one wrapper around your guard.
- **Guards.** `web` and `api` keep separate role sets, so a user can be an admin in one and a guest in the other.
- **`*`** is the permission that means everything, as it is in `@factoria-js/auth`.

No runtime dependencies. It uses the query builder of `@factoria-js/database`, not the ORM.

## Setup

Create the tables with a migration, in `database/migrations/0002_access.ts`:

```ts
import { accessMigration } from '@factoria-js/access'

export default accessMigration()
```

Add the plugin after `database()`, and wrap the guard whose users should get database permissions:

```ts
import { access, accessGuard } from '@factoria-js/access'
import { auth, sessionGuard } from '@factoria-js/auth'
import type { UserProvider } from '@factoria-js/auth'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'

const provider: UserProvider = { findById: (id) => Promise.resolve({ id }) }
const db = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: 'app.sqlite' }) } })

export const plugins = [
  http(),
  database(db),
  session({ store: 'memory' }),
  access({ guard: 'web' }),
  auth({ guards: { web: accessGuard(sessionGuard({ provider }), { guard: 'web' }) }, default: 'web' }),
]
```

## Use it

Manage roles and permissions with the `access` service. A *subject* is `{ type, id }`; `access.subject(user)`
makes one from an auth user.

```ts
import type { AccessService } from '@factoria-js/access'

export async function seed(access: AccessService, user: { readonly id: number }): Promise<boolean> {
  await access.createRole('editor')
  await access.createPermission('posts.edit')
  await access.givePermissionToRole('editor', 'posts.edit')

  const subject = access.subject(user)
  await access.assignRole(subject, 'editor')
  await access.givePermissionTo(subject, 'posts.edit') // directly, no role needed
  return access.hasPermission(subject, 'posts.edit')
}
```

Protect routes. Put the auth middleware first:

```ts
import { requirePermission, requireRole } from '@factoria-js/access'
import { get } from '@factoria-js/http'

export const edit = get('/posts/:id/edit', { use: ['session', 'auth', requirePermission('posts.edit')] }, () => ({ ok: true }))
export const admin = get('/admin', { use: ['session', 'auth', requireRole('admin', 'owner')] }, () => ({ ok: true }))
```

Without a signed-in user the answer is `401` `FCT_E093`; without the role or permission it is `403` `FCT_E094`,
both as `application/problem+json`. A route that lists several names needs **one** of them.

Inside a handler, `ctx.auth.can('posts.edit')` is now true for the permissions in the database:

<!-- no-test -->
```ts
router.get('/posts/:id', { use: ['session', 'auth'] }, ({ auth }) => ({ canEdit: auth.can('posts.edit') }))
```

## Service

| Method | Does |
| ------ | ---- |
| `createRole(name)` / `createPermission(name)` | Creates it, or returns the one that exists. |
| `givePermissionToRole(role, permissions)` | Adds one or several permissions to a role. |
| `revokePermissionFromRole(role, permission)` | Removes it; `false` when the role did not have it. |
| `assignRole(subject, roles)` / `removeRole(subject, role)` | Adds or removes roles of a subject. |
| `syncRoles(subject, roles)` | Makes the subject's roles exactly `roles`, in one transaction. |
| `givePermissionTo(subject, permissions)` / `revokePermissionTo(subject, permission)` | Direct permissions. |
| `hasRole`, `hasAnyRole`, `hasAllRoles` | Role checks. An empty list is `false`. |
| `hasPermission(subject, permission)` | True when granted directly or through a role, or when the subject holds `*`. |
| `permissionsOf(subject)` / `rolesOf(subject)` / `grantsOf(subject)` | Sorted names. `grantsOf` reads both at once. |

Every method takes an optional last argument `{ guard, scope }`. Names are checked (`FCT_E042` for a bad one); giving a
role or permission that does not exist is `FCT_E073`. Granting twice is fine.

### Scoped grants and `wildcard: false`

Run `accessScopeMigration()` alongside `accessMigration()` to grant roles or permissions within a named scope (such as
`'org:1'`):

```ts
import { accessMigration, accessScopeMigration, requirePermission } from '@factoria-js/access'
import type { AccessService } from '@factoria-js/access'

export const migrations = { '0001_access': accessMigration(), '0002_access_scope': accessScopeMigration() }

export async function checkOrg(access: AccessService, user: { readonly id: number }) {
  const subject = access.subject(user)
  await access.assignRole(subject, 'editor', { scope: 'org:1' })
  const inOrg1 = await access.hasPermission(subject, 'posts.edit', { scope: 'org:1' })
  const exactOnly = await access.hasPermission(subject, 'posts.edit', { scope: 'org:1', wildcard: false })
  return { inOrg1, exactOnly }
}

// Refuse `*` on sensitive routes or resolve the scope from the request context:
export const publish = requirePermission('posts.publish', { wildcard: false, scope: (ctx) => `org:${ctx.params.orgId}` })
```

- A grant with a `scope` applies only to checks with the same `scope`.
- An unscoped grant keeps applying everywhere (both unscoped and scoped checks).
- `wildcard: false` on `hasPermission` or `requirePermission` requires the named permission itself and refuses `*`.

## How `ctx.auth.can` works

The `abilities` option of `sessionGuard` is **synchronous**: it runs while the user is loaded and cannot ask a
database anything. Instead of caching permissions in the process (stale, and wrong across servers), `accessGuard`
wraps the guard. `Guard.authenticate` is async, so the wrapper authenticates with the real guard, loads the grants
of the user, and hands `@factoria-js/auth` the guard's own abilities **plus** the user's permissions. `can()` stays
synchronous, nothing outside `@factoria-js/auth` is patched, and a change in the database shows on the next request.

The grants are loaded once per request (three queries, in parallel) and kept in `ctx.state`; `requireRole`,
`requirePermission` and `can()` share them.

Requests authenticated by an **API token** are different: the token's own abilities decide `can()`, as in
`@factoria-js/auth`. `requirePermission` also holds the token to its list, so a token never gives a user more than the
user has, and the user never gets more than the token lists (`*` on a token changes nothing).

## Options

| Option | Default | Meaning |
| ------ | ------- | ------- |
| `access({ guard })` | `web` | The guard of calls that name none. Roles, permissions and grants are separate per guard. |
| `access({ subjectType })` | `user` | The `type` of the subject that `access.subject(user)` builds. |
| `accessGuard(guard, { guard })` | required | The guard name the user's roles are read under; use the key in `auth({ guards })`. |
| `accessGuard(guard, { access })` | the `'access'` binding | A service to use instead, e.g. in a script. |

## Tables

`accessMigration()` creates `access_roles` and `access_permissions` (`id`, `name`, `guard`; unique on `name` +
`guard`), `access_role_permissions`, `access_subject_roles` and `access_subject_permissions`. Foreign keys cascade,
so deleting a role removes its links. Subject ids are stored as text, so `7` and `'7'` are the same subject.

## Notes

- Fails closed: a missing user, an unknown role, a bad guard name or a permission of another guard never grants access.
- Revoking a direct permission does not remove one that a role still gives.
- Roles are not hierarchical, and there are no per-model permissions: a permission is a name you choose.

## Credit

The idea and the shape of this package are inspired by
[spatie/laravel-permission](https://github.com/spatie/laravel-permission) by [Spatie](https://spatie.be), the
roles and permissions package for Laravel (MIT licence). `@factoria-js/access` is a separate implementation written
for Factoria: no code was copied.

## Public entry point

`packages/access/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/access`: roles and permissions in the database, route middleware and `ctx.auth.can`
 * support for `@factoria-js/auth`. Inspired by spatie/laravel-permission (https://github.com/spatie/laravel-permission).
 */
// Type-only and erased on emit: the module augmentations of these packages (container bindings, `ctx.auth`,
// middleware types) must be reachable when this package is built on its own (see @factoria-js/security's index).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/auth'
import type {} from '@factoria-js/database'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { accessGuard } from './guard.ts'
export type { AccessGuardOptions } from './guard.ts'
export { requirePermission, requireRole } from './middleware.ts'
export type { RequirePermissionOptions, RequireRoleOptions } from './middleware.ts'
export { ACCESS_TABLES, accessMigration, accessScopeMigration } from './migration.ts'
export { access } from './plugin.ts'
export { createAccess, subjectOf } from './service.ts'
```
