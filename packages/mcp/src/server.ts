/**
 * AI-agent server: a Model Context Protocol server over stdio (JSON-RPC 2.0, one message
 * per line) that lets coding agents read the app instead of guessing it. Tools: `app_info`,
 * `list_routes`, `database_schema`, `config` (secrets redacted by core), `last_error`. It is read
 * only: no tool changes data or runs code. Packages can ship agent guidelines as prompts.
 */
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { redact } from '@factoria-js/core'
import type { AppContext } from '@factoria-js/core'
import { reportTools } from './report-tools.ts'

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const

export interface McpTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  run(args: Readonly<Record<string, unknown>>): Promise<unknown> | unknown
}

export interface McpGuideline {
  /** Prompt name, e.g. `factoria-orm`. */
  readonly name: string
  readonly description: string
  readonly text: string
}

export interface McpServerOptions {
  readonly app: AppContext
  readonly version?: string
  /** Extra tools from packages or the app. */
  readonly tools?: readonly McpTool[]
  /** Agent guidelines served as MCP prompts. */
  readonly guidelines?: readonly McpGuideline[]
}

interface Request {
  readonly jsonrpc: '2.0'
  readonly id?: string | number
  readonly method: string
  readonly params?: Readonly<Record<string, unknown>>
}

const NO_INPUT = { type: 'object', properties: {}, additionalProperties: false } as const

/** The last error the app logged or threw, for `last_error`. */
let lastError: { readonly at: string; readonly name: string; readonly message: string; readonly code?: unknown } | undefined

export function recordLastError(error: unknown): void {
  lastError = {
    at: new Date().toISOString(),
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
    ...(typeof (error as { code?: unknown })?.code === 'string' ? { code: (error as { code: string }).code } : {}),
  }
}

function builtInTools(app: AppContext): McpTool[] {
  const has = (name: string): boolean => app.container.has(name as never)
  return [
    {
      name: 'app_info',
      description: 'Name, environment, lifecycle state and loaded plugins of the Factoria app',
      inputSchema: NO_INPUT,
      run: () => ({ name: app.name, env: app.env, state: app.state, plugins: app.plugins.map((plugin) => ({ name: plugin.name, version: (plugin as { version?: string }).version })) }),
    },
    {
      name: 'list_routes',
      description: 'Every HTTP route: method, pattern, name, middleware',
      inputSchema: NO_INPUT,
      run: () => {
        if (!has('http.router')) return { routes: [], note: '@factoria-js/http is not installed' }
        const router = app.container.make('http.router' as never) as { list(): readonly { method: string; pattern: string; name?: string; middleware: readonly string[] }[] }
        return { routes: router.list().map((route) => ({ method: route.method, pattern: route.pattern, name: route.name ?? null, middleware: route.middleware })) }
      },
    },
    {
      name: 'database_schema',
      description: 'Tables and columns of the default database connection',
      inputSchema: NO_INPUT,
      run: async () => {
        if (!has('db')) return { tables: [], note: '@factoria-js/database is not installed' }
        const db = app.container.make('db' as never) as { dialect: { name: string }; rawQuery(sql: string): Promise<{ rows: Record<string, unknown>[] }> }
        const sql =
          db.dialect.name === 'sqlite'
            ? "select m.name as table_name, p.name as column_name, p.type as data_type, case when p.\"notnull\" = 1 then 'NO' else 'YES' end as is_nullable from sqlite_master m join pragma_table_info(m.name) p where m.type = 'table' and m.name not like 'sqlite_%' order by m.name, p.cid"
            : `select table_name, column_name, data_type, is_nullable from information_schema.columns where table_schema = ${db.dialect.name === 'postgres' ? 'current_schema()' : 'database()'} order by table_name, ordinal_position`
        const rows = (await db.rawQuery(sql)).rows
        const tables: Record<string, { name: string; type: string; nullable: boolean }[]> = {}
        for (const row of rows) {
          const table = String(row.table_name ?? row.TABLE_NAME)
          ;(tables[table] ??= []).push({ name: String(row.column_name ?? row.COLUMN_NAME), type: String(row.data_type ?? row.DATA_TYPE), nullable: String(row.is_nullable ?? row.IS_NULLABLE) === 'YES' })
        }
        return { dialect: db.dialect.name, tables }
      },
    },
    {
      name: 'config',
      description: 'The resolved configuration with secrets redacted',
      inputSchema: NO_INPUT,
      run: () => redact(app.config.all()),
    },
    {
      name: 'last_error',
      description: 'The most recent error the app reported (name, message, code, time)',
      inputSchema: NO_INPUT,
      run: () => lastError ?? { none: true },
    },
  ]
}

/** Handles one JSON-RPC message; returns the response, or undefined for notifications. */
export function createMcpHandler(options: McpServerOptions) {
  const tools = new Map([...builtInTools(options.app), ...reportTools(options.app), ...(options.tools ?? [])].map((tool) => [tool.name, tool]))
  const guidelines = new Map((options.guidelines ?? []).map((guideline) => [guideline.name, guideline]))
  const reply = (id: Request['id'], result: unknown) => ({ jsonrpc: '2.0' as const, id: id ?? null, result })
  const failure = (id: Request['id'], code: number, message: string, data?: unknown) => ({ jsonrpc: '2.0' as const, id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } })

  return async (message: unknown): Promise<object | undefined> => {
    if (message === null || typeof message !== 'object' || (message as Request).jsonrpc !== '2.0' || typeof (message as Request).method !== 'string') {
      return failure(undefined, -32600, 'Invalid Request')
    }
    const request = message as Request
    const notification = request.id === undefined
    try {
      switch (request.method) {
        case 'initialize': {
          const requested = String(request.params?.protocolVersion ?? '')
          const version = (PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : PROTOCOL_VERSIONS[0]
          return reply(request.id, {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
            serverInfo: { name: 'factoria', title: `Factoria app ${options.app.name}`, version: options.version ?? '1.0.0' },
            instructions: 'Read-only view of a Factoria app. For how the framework works, use docs_search, docs_read, api_lookup and explain_error (built from the installed version) instead of reading node_modules/@factoria-js. For this app, use list_routes, database_schema, config and last_error before changing code. With @factoria-js/reports installed, list_export_runs, get_export_run and list_import_batches show what the app already exported and imported.',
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
            const result = await tool.run((request.params?.arguments ?? {}) as Record<string, unknown>)
            return reply(request.id, { content: [{ type: 'text', text: JSON.stringify(result, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value), 2) }], structuredContent: result, isError: false })
          } catch (error) {
            return reply(request.id, { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true })
          }
        }
        case 'prompts/list':
          return reply(request.id, { prompts: [...guidelines.values()].map((guideline) => ({ name: guideline.name, description: guideline.description })) })
        case 'prompts/get': {
          const guideline = guidelines.get(String(request.params?.name))
          if (guideline === undefined) return failure(request.id, -32602, `Unknown prompt: ${String(request.params?.name)}`)
          return reply(request.id, { description: guideline.description, messages: [{ role: 'user', content: { type: 'text', text: guideline.text } }] })
        }
        default:
          return notification ? undefined : failure(request.id, -32601, `Method not found: ${request.method}`)
      }
    } catch (error) {
      return notification ? undefined : failure(request.id, -32603, error instanceof Error ? error.message : String(error))
    }
  }
}

/** Serves MCP over stdio until `input` ends. Logs must go to stderr: stdout carries the protocol. */
export async function serveMcp(options: McpServerOptions & { readonly input?: Readable; readonly output?: Writable }): Promise<void> {
  const handle = createMcpHandler(options)
  const output = options.output ?? process.stdout
  const lines = createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity })
  const pending: Promise<void>[] = []
  for await (const line of lines) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`)
      continue
    }
    pending.push(
      handle(parsed).then((response) => {
        if (response !== undefined) output.write(`${JSON.stringify(response)}\n`)
      }),
    )
  }
  await Promise.all(pending)
}
