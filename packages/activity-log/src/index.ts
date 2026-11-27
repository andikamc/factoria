/**
 * Public API of `@factoria/activity-log`: an explicit, human-readable log of business events ("Ana approved
 * invoice #12"). Inspired by spatie/laravel-activitylog (https://github.com/spatie/laravel-activitylog).
 * Column-level change history is `@factoria/orm`'s job, not this package's.
 */
// Type-only and erased on emit: the module augmentations of this package (container bindings) must be
// reachable when it is built on its own (see @factoria/security's index for the full reason).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { DEFAULT_ACTIVITY_TABLE, activityLogMigration, activityLogOutcomeMigration } from './migration.ts'
export { activityLog } from './plugin.ts'
export { createActivityLog } from './service.ts'
