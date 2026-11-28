/**
 * Public API of `@factoria-js/http/conformance`: a `node:test` suite any `HttpDriver` must pass.
 * Needs `@factoria-js/testing` (optional peer). The main `@factoria-js/http` entry never imports it.
 */
export type * from './contracts.ts'

export { conformanceCases, runHttpConformance } from './suite.ts'
