/**
 * Public API of `@factoria/view`: the `ViewEngine` contract, an engine registry and the
 * `ctx.view` API. `@factoria/template`, `@factoria/vue` and `@factoria/inertia` plug into it.
 */
export type * from './contracts.ts'
export { createViewContext, createViewRegistry } from './registry.ts'
export { view } from './plugin.ts'
export type { ViewOptions } from './plugin.ts'
