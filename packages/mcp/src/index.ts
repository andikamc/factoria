/** Public API of `@factoria-js/mcp`. */
export { mcp } from './plugin.ts'
export type { McpPluginOptions } from './plugin.ts'
export { PROTOCOL_VERSIONS, createMcpHandler, recordLastError, serveMcp } from './server.ts'
export type { McpGuideline, McpServerOptions, McpTool } from './server.ts'
