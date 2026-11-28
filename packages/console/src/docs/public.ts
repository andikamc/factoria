/** The docs index of the installed @factoria-js packages, and its MCP tools (used by `fct mcp`). */
export { buildDocsIndex, exportedSymbols, installedPackages, isFrameworkSource, readmeSections, tokens } from './index.ts'
export type { BuildOptions, DocEntry, DocHit, DocKind, DocsIndex, ExportedSymbol } from './index.ts'
export { docsTools } from './tools.ts'
export type { DocsTool } from './tools.ts'
export { createDocsMcpHandler, serveDocsMcp } from './mcp.ts'
