/**
 * Public API of `@factoria-js/dto`: typed data objects that validate input, map names, hide fields and emit
 * TypeScript for front-ends. Inspired by spatie/laravel-data (https://github.com/spatie/laravel-data).
 */
export type * from './contracts.ts'
export { defineData, isDataClass } from './data.ts'
export { toTypeScript } from './typescript.ts'
