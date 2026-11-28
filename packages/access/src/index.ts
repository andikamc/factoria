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
