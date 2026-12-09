/**
 * Public API of `@factoria-js/inertia`: the Inertia protocol v2 for Factoria HTTP handlers.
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
export { inertia } from './plugin.ts'
export { always, defer, deepMerge, merge, optional, scroll } from './props.ts'
export type { CursorPage, DeepMergeOptions, MergeOptions, OffsetPage, ScrollablePage, ScrollOptions } from './props.ts'
