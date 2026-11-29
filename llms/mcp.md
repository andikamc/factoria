# @factoria-js/mcp

- **Version**: `1.0.2`
- **Directory**: `packages/mcp`
- **Description**: Factoria AI-agent server: an MCP server (stdio) exposing app info, routes, schema, config and the last error

## README

# @factoria-js/mcp

`fct mcp` serves your app to AI coding agents over the [Model Context Protocol](https://modelcontextprotocol.io) on stdio, so an agent reads the real routes and schema instead of guessing them. Every tool is read-only.

## Use it

```ts
import { createApp } from '@factoria-js/core'
import { mcp } from '@factoria-js/mcp'

export const app = createApp({ name: 'billing', plugins: [mcp()] })
```

Register the server with an agent:

```json
{ "mcpServers": { "billing": { "command": "npx", "args": ["fct", "mcp"] } } }
```

## Tools

| Tool | Returns |
|---|---|
| `app_info` | Name, environment, lifecycle state, loaded plugins |
| `list_routes` | Method, pattern, name and middleware of every route |
| `database_schema` | Tables and columns of the default connection (SQLite, MySQL, PostgreSQL) |
| `config` | The resolved configuration, with secrets redacted by `@factoria-js/core` |
| `last_error` | The most recent error the app reported (name, message, code, time) |
| `list_export_runs` | Recent `export_runs` rows (status, rows, bytes, error, times), filterable by `status`; newest first |
| `get_export_run` | One export run by id, with the reason when it failed |
| `list_import_batches` | Recent `import_batches` rows: name, status, rejected count |

The three `export_runs` / `import_batches` tools appear when `@factoria-js/database` is installed, and answer with the hint "run `fct migrate`" when the tables do not exist yet, so an agent learns what to do instead of reading a raw SQL error.

Packages and apps add tools with `mcp({ tools: [...] })`, and ship agent guidelines as MCP prompts with `mcp({ guidelines: [{ name, description, text }] })`.

Protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05` are accepted. Logs must go to stderr, because stdout carries the protocol.

## Public entry point

`packages/mcp/src/index.ts`

```ts
/** Public API of `@factoria-js/mcp`. */
export { mcp } from './plugin.ts'
export type { McpPluginOptions } from './plugin.ts'
export { PROTOCOL_VERSIONS, createMcpHandler, recordLastError, serveMcp } from './server.ts'
export type { McpGuideline, McpServerOptions, McpTool } from './server.ts'
```
