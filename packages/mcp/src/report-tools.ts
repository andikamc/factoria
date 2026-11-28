/**
 * Agent tools for `@factoria-js/reports`: let an agent read export runs and import batches instead of guessing
 * from the code. Read-only: no tool starts an export, retries one, or writes a row.
 */
import type { AppContext } from '@factoria-js/core'
import type { McpTool } from './server.ts'

/** Just the query-builder surface these tools use; `@factoria-js/mcp` does not depend on `@factoria-js/reports`. */
interface Chain<R = Record<string, unknown>> {
  orderBy(column: string, direction?: 'asc' | 'desc'): Chain<R>
  where(column: string, value: unknown): Chain<R>
  limit(count: number): Chain<R>
  get(): Promise<readonly R[]>
  first(): Promise<R | undefined>
}

interface ReportDatabase {
  from(table: string): Chain
}

const asInt = (value: unknown, fallback: number, max: number): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.trunc(parsed), max) : fallback
}

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/** The two reports tables are created by `reportsMigration()`; say so instead of failing with a raw SQL error. */
const notReady = (error: unknown): { readonly error: string; readonly hint: string } => ({
  error: error instanceof Error ? error.message : String(error),
  hint: 'The reports tables are created by reportsMigration(); run `fct migrate`.',
})

const presentRun = (row: Record<string, unknown>) => ({
  id: String(row.id),
  status: String(row.status),
  rows: Number(row.row_count ?? 0),
  bytes: Number(row.byte_count ?? 0),
  attempts: Number(row.attempts ?? 0),
  error: row.error === null || row.error === undefined ? null : String(row.error),
  createdAt: iso(row.created_at),
  startedAt: iso(row.started_at),
  finishedAt: iso(row.finished_at),
  expiresAt: iso(row.expires_at),
})

export function reportTools(app: AppContext): readonly McpTool[] {
  if (!app.container.has('db' as never)) return []
  const db = (): ReportDatabase => app.container.make('db' as never) as unknown as ReportDatabase
  return [
    {
      name: 'list_export_runs',
      description: 'Recent export runs (export_runs): status, rows, bytes, error and timestamps. Newest first.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'Only runs in this status: queued, running, done, failed, expired' },
          limit: { type: 'number', description: 'How many runs (default 20, max 100)' },
        },
        additionalProperties: false,
      },
      async run(args) {
        const limit = asInt(args.limit, 20, 100)
        const status = asString(args.status)
        try {
          const query = db().from('export_runs')
          const scoped = status === undefined ? query : query.where('status', status)
          const rows = await scoped.orderBy('created_at', 'desc').limit(limit).get()
          return { runs: rows.map(presentRun), count: rows.length }
        } catch (error) {
          return notReady(error)
        }
      },
    },
    {
      name: 'get_export_run',
      description: 'One export run by id, with the reason when it failed.',
      inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The run id' } }, required: ['id'], additionalProperties: false },
      async run(args) {
        const id = asString(args.id)
        if (id === undefined) return { error: 'id is required' }
        try {
          const row = await db().from('export_runs').where('id', id).first()
          return row === undefined ? { error: `No export run with id ${id}.` } : presentRun(row)
        } catch (error) {
          return notReady(error)
        }
      },
    },
    {
      name: 'list_import_batches',
      description: 'Recent import batches (import_batches): name, status, staged and rejected counts.',
      inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'How many batches (default 20, max 100)' } }, additionalProperties: false },
      async run(args) {
        const limit = asInt(args.limit, 20, 100)
        try {
          const rows = await db().from('import_batches').orderBy('created_at', 'desc').limit(limit).get()
          return {
            batches: rows.map((row) => ({
              id: String(row.id),
              name: String(row.name ?? ''),
              status: String(row.status),
              rejected: Number(row.rejected_count ?? 0),
              createdAt: iso(row.created_at),
            })),
            count: rows.length,
          }
        } catch (error) {
          return notReady(error)
        }
      },
    },
  ]
}
