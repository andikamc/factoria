/**
 * Public API of `@factoria-js/flags`: OpenFeature-compatible evaluation, a database
 * provider and stable percentage rollouts.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { bucketOf, inRollout } from './bucket.ts'
export { createFlagClient } from './client.ts'
export { createDatabaseFlagProvider } from './database-provider.ts'
export { resolveFlag } from './evaluate.ts'
export { flags } from './plugin.ts'
