/**
 * Public API of `@factoria-js/taggable`: tags for any `{ type, id }` subject, stored in the database. Inspired by
 * spatie/laravel-tags (https://github.com/spatie/laravel-tags).
 */
// Type-only and erased on emit: the module augmentation of `@factoria-js/database` (the `'db'` container binding) must
// be reachable when this package is built on its own (see @factoria-js/access's index).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { TAG_TABLES, tagsMigration } from './migration.ts'
export { taggable } from './plugin.ts'
export { createTags, nameOf } from './service.ts'
export { slugify } from './validate.ts'
