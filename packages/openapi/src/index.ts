/** Public API of `@factoria-js/openapi`. */
export type * from './contracts.ts'
export { generateClient, schemaToType } from './client.ts'
export { breakingAllowed, diffOpenApi, majorOf } from './diff.ts'
export { buildOpenApi, toOpenApiPath } from './document.ts'
export { renderOpenApiHtml } from './html.ts'
export { openapi } from './plugin.ts'
