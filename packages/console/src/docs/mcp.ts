/**
 * `fct docs:mcp`: the docs tools alone, as an MCP server on stdio. It needs no app boot (no `.env`, no
 * database) and no `@factoria-js/mcp`, so `.mcp.json` can register it in every Factoria project. The full
 * `fct mcp` (from `@factoria-js/mcp`) serves the same tools next to the app's own.
 *
 * JSON-RPC 2.0, one message per line: `initialize`, `ping`, `tools/list`, `tools/call`.
 */
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { docsTools } from './tools.ts'

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const

interface Request {
  readonly jsonrpc?: string
  readonly id?: string | number
  readonly method?: string
  readonly params?: Readonly<Record<string, unknown>>
}

const reply = (id: Request['id'], result: unknown) => ({ jsonrpc: '2.0' as const, id: id ?? null, result })
const failure = (id: Request['id'], code: number, message: string) => ({ jsonrpc: '2.0' as const, id: id ?? null, error: { code, message } })

export function createDocsMcpHandler(root: string, version = '1.0.0') {
  const tools = new Map(docsTools(root).map((tool) => [tool.name, tool]))

  return (message: unknown): object | undefined => {
    const request = (message ?? {}) as Request
    if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') return failure(undefined, -32600, 'Invalid Request')
    switch (request.method) {
      case 'initialize': {
        const requested = String(request.params?.protocolVersion ?? '')
        return reply(request.id, {
          protocolVersion: (PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'factoria-docs', title: 'Factoria framework docs', version },
          instructions: 'The Factoria framework docs for the version installed in this project. Use docs_search, then docs_read or api_lookup, and explain_error for FCT_E codes, instead of reading node_modules/@factoria-js.',
        })
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return undefined
      case 'ping':
        return reply(request.id, {})
      case 'tools/list':
        return reply(request.id, { tools: [...tools.values()].map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) })
      case 'tools/call': {
        const tool = tools.get(String(request.params?.name))
        if (tool === undefined) return failure(request.id, -32602, `Unknown tool: ${String(request.params?.name)}`)
        try {
          const result = tool.run((request.params?.arguments ?? {}) as Record<string, unknown>)
          return reply(request.id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false })
        } catch (error) {
          return reply(request.id, { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true })
        }
      }
      default:
        return request.id === undefined ? undefined : failure(request.id, -32601, `Method not found: ${request.method}`)
    }
  }
}

/** Serves until `input` ends. Only protocol messages go to `output`. */
export async function serveDocsMcp(options: { readonly root: string; readonly version?: string; readonly input?: Readable; readonly output?: Writable }): Promise<void> {
  const handle = createDocsMcpHandler(options.root, options.version)
  const output = options.output ?? process.stdout
  for await (const line of createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity })) {
    if (line.trim() === '') continue
    let response: object | undefined
    try {
      response = handle(JSON.parse(line))
    } catch {
      response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
    }
    if (response !== undefined) output.write(`${JSON.stringify(response)}\n`)
  }
}
