/**
 * Public API of `@factoria-js/vue`: server-side rendering of Vue pages with state for hydration.
 */
export type * from './contracts.ts'
export { createVueEngine } from './engine.ts'
export { vue } from './plugin.ts'
export { STATE_ELEMENT_ID, parseState, serializeState } from './state.ts'
