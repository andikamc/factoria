/**
 * Public API of `@factoria-js/vite`: `@vite` tags for the Vite dev server and the production manifest,
 * and a static handler for the hashed build assets.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
import type {} from '@factoria-js/view'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { IMMUTABLE_CACHE_CONTROL, serveAsset } from './assets.ts'
export { vite } from './plugin.ts'
export { createVite } from './vite.ts'
export type { Vite, ViteRuntimeOptions } from './vite.ts'
