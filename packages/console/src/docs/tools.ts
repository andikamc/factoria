/**
 * The docs as MCP tools, for `fct mcp`: `docs_search`, `docs_read`, `api_lookup`, `explain_error`.
 * Shaped like `@factoria-js/mcp`'s `McpTool` without importing it, so neither package depends on the other.
 * The index is built once per server, on the first call, from the packages installed at `root`.
 */
import { ERROR_CODES, explain } from '@factoria-js/core'
import { buildDocsIndex } from './index.ts'
import type { DocKind, DocsIndex } from './index.ts'

export interface DocsTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  run(args: Readonly<Record<string, unknown>>): unknown
}

const KINDS: readonly DocKind[] = ['guide', 'api', 'error', 'command']
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

export function docsTools(root: string): readonly DocsTool[] {
  let index: DocsIndex | undefined
  const docs = (): DocsIndex => (index ??= buildDocsIndex({ root, errors: ERROR_CODES }))

  return [
    {
      name: 'docs_search',
      description:
        'Search the Factoria framework docs for the version installed in this app: README sections, every exported function and type, error codes and fct commands. Use this instead of reading node_modules/@factoria-js. Returns ranked ids with excerpts; open one with docs_read.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What you want to know, in words or a symbol name, e.g. "upsert on conflict" or "parseMultipart"' },
          package: { type: 'string', description: 'Only this package, e.g. "orm" or "@factoria-js/orm"' },
          kind: { type: 'string', enum: KINDS, description: 'Only guides, exported APIs, error codes or commands' },
          limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Most results (default 8)' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      run(args) {
        const query = text(args.query)
        if (query === undefined) throw new Error('query is required')
        const kind = text(args.kind)
        if (kind !== undefined && !KINDS.includes(kind as DocKind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`)
        const packageName = text(args.package)
        const limit = typeof args.limit === 'number' ? Math.min(25, Math.max(1, Math.floor(args.limit))) : 8
        const hits = docs().search(query, { ...(packageName === undefined ? {} : { package: packageName }), ...(kind === undefined ? {} : { kind: kind as DocKind }), limit })
        return {
          query,
          results: hits.map((hit) => ({
            id: hit.entry.id,
            kind: hit.entry.kind,
            package: hit.entry.package,
            version: hit.entry.version,
            title: hit.entry.title,
            excerpt: hit.entry.text.replace(/\s+/g, ' ').slice(0, 320),
          })),
          ...(hits.length === 0 ? { hint: 'Nothing matched. Try other words, a symbol name with api_lookup, or narrow with package.' } : {}),
        }
      },
    },
    {
      name: 'docs_read',
      description: 'Read one docs entry in full by the id docs_search returned (a README section, an export or an error code).',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'e.g. "@factoria-js/orm#4-race-safe-upsert-firstorcreate-and-updateorcreate"' } }, required: ['id'], additionalProperties: false },
      run(args) {
        const id = text(args.id)
        const entry = id === undefined ? undefined : docs().get(id)
        if (entry === undefined) throw new Error(`No docs entry "${String(args.id)}". Use docs_search first and pass one of its ids.`)
        return entry
      },
    },
    {
      name: 'api_lookup',
      description: 'The signature and doc comment of an exported Factoria function, class, interface or type, for the installed version.',
      inputSchema: {
        type: 'object',
        properties: { symbol: { type: 'string', description: 'Export name, e.g. "createConnectionRegistry" or "UpsertOptions"' }, package: { type: 'string', description: 'Only this package' } },
        required: ['symbol'],
        additionalProperties: false,
      },
      run(args) {
        const symbol = text(args.symbol)
        if (symbol === undefined) throw new Error('symbol is required')
        const found = docs().lookup(symbol, text(args.package))
        if (found.length > 0) return { symbol, results: found }
        const near = docs().search(symbol, { kind: 'api', limit: 5 }).map((hit) => hit.entry.title)
        throw new Error(`No export named "${symbol}".${near.length === 0 ? '' : ` Closest: ${near.join(', ')}.`}`)
      },
    },
    {
      name: 'explain_error',
      description: 'What an FCT_E… error code means and how to fix it.',
      inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'e.g. "FCT_E070"' } }, required: ['code'], additionalProperties: false },
      run(args) {
        const code = (text(args.code) ?? '').toUpperCase()
        const info = explain(code)
        if (info === undefined) throw new Error(`Unknown error code "${code}". Known codes look like FCT_E001 to ${Object.keys(ERROR_CODES).at(-1)}.`)
        return { code, ...info }
      },
    },
  ]
}
