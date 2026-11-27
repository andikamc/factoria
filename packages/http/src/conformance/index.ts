/**
 * Public API of `@factoria/http/conformance`: a `node:test` suite any `HttpDriver` must pass.
 * Needs `@factoria/testing` (optional peer). The main `@factoria/http` entry never imports it.
 */
export type * from './contracts.ts'

export { conformanceCases, runHttpConformance } from './suite.ts'
