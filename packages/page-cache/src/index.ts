/**
 * Public API of `@factoria/page-cache`: full-response caching for GET and HEAD routes on `@factoria/cache`,
 * per user, with tag invalidation. Inspired by spatie/laravel-responsecache
 * (https://github.com/spatie/laravel-responsecache).
 */
// Type-only and erased on emit: the module augmentations of these packages (container bindings, `ctx.auth`) must be
// reachable when this package is built on its own (see @factoria/security's index for the full reason).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria/cache'
import type {} from '@factoria/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { cachePage } from './middleware.ts'
export { createPageCache } from './page-cache.ts'
export { pageCache } from './plugin.ts'
