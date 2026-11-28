/**
 * Public API of `@factoria-js/view`: the `ViewEngine` contract, an engine registry and the
 * `ctx.view` API. `@factoria-js/template`, `@factoria-js/vue` and `@factoria-js/inertia` plug into it.
 */
export type * from './contracts.ts'
export { createViewContext, createViewRegistry } from './registry.ts'
export { view } from './plugin.ts'
export type { ViewOptions } from './plugin.ts'
