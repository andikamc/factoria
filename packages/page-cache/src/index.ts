/**
 * Public API of `@factoria-js/page-cache`: full-response caching for GET and HEAD routes on `@factoria-js/cache`,
 * per user, with tag invalidation. Inspired by spatie/laravel-responsecache
 * (https://github.com/spatie/laravel-responsecache).
 */
// Type-only and erased on emit: the module augmentations of these packages (container bindings, `ctx.auth`) must be
// reachable when this package is built on its own (see @factoria-js/security's index for the full reason).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/cache'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { cachePage } from './middleware.ts'
export { createPageCache } from './page-cache.ts'
export { pageCache } from './plugin.ts'
