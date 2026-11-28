/**
 * `@factoria-js/validator` — typed schemas implementing Standard Schema v1 (`vendor: 'factoria'`).
 */
export { schema } from './builders.ts'
export { ValidationError } from './schema.ts'
export type * from './contracts.ts'
export { isOptional, toJsonSchema } from './json-schema.ts'
