import { definePlugin } from '@factoria-js/core'
import type { McpGuideline, McpTool } from './server.ts'
import { recordLastError, serveMcp } from './server.ts'

export interface McpPluginOptions {
  readonly tools?: readonly McpTool[]
  readonly guidelines?: readonly McpGuideline[]
}

/**
 * The framework docs as tools (`docs_search`, `docs_read`, `api_lookup`, `explain_error`), from
 * `@factoria-js/console`, which is installed wherever `fct mcp` runs. Loaded lazily so this package keeps
 * no dependency on the CLI; without it the server simply has no docs tools.
 */
async function docsToolsFor(root: string): Promise<readonly McpTool[]> {
  try {
    const specifier = '@factoria-js/console/docs'
    const module = (await import(specifier)) as { docsTools(root: string): readonly McpTool[] }
    return module.docsTools(root)
  } catch {
    return []
  }
}

const mcpPlugin = definePlugin<McpPluginOptions>({
  name: '@factoria-js/mcp',
  boot({ extend, config, hooks }) {
    hooks.on('http:error' as never, ((error: unknown) => recordLastError(error)) as never)
    const command = {
      kind: 'command' as const,
      name: 'mcp',
      description: 'Serve the app to AI coding agents over MCP (stdio)',
      definition: {
        description: 'Serve the app to AI coding agents over the Model Context Protocol on stdio (read only)',
        async run(context: { app(): Promise<Parameters<typeof serveMcp>[0]['app']>; readonly cwd: string }) {
          const app = await context.app()
          const tools = [...(await docsToolsFor(context.cwd)), ...(config.tools ?? [])]
          await serveMcp({ app, tools, ...(config.guidelines === undefined ? {} : { guidelines: config.guidelines }) })
          return 0
        },
      },
    }
    extend.command(command)
  },
})

/**
 * `fct mcp` for AI coding agents. Register it with an agent, e.g.
 * `{ "mcpServers": { "app": { "command": "npx", "args": ["fct", "mcp"] } } }`.
 */
export function mcp(options: McpPluginOptions = {}) {
  return mcpPlugin(options)
}
