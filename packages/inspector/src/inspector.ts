import { randomUUID } from 'node:crypto'
import { FactoriaError, currentContext, definePlugin, tracingChannels } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { escapeHtml } from '@factoria-js/support'
import { hostAllowed } from './host.ts'
import { summarizeQueries } from './query-log.ts'

export type EntryType = 'request' | 'query' | 'exception' | 'job' | 'mail' | 'log' | (string & {})

export interface InspectorEntry {
  readonly id: string
  readonly type: EntryType
  readonly at: number
  /** Request id of the request that produced it, when there is one. */
  readonly requestId: string | undefined
  readonly data: Readonly<Record<string, unknown>>
}

export interface InspectorOptions {
  /** Entries kept in memory (ring buffer). Default 1000. */
  readonly limit?: number
  /** Default `/_inspector`. */
  readonly path?: string
  /** Outside `local` the dashboard answers only when this returns true; otherwise 404. */
  readonly gate?: (ctx: HttpContext) => boolean | Promise<boolean>
  /** Record outside `local` too (still behind the gate). Default false. */
  readonly recordInProduction?: boolean
  /**
   * Host names besides loopback that may open the dashboard (a LAN IP or dev domain). Exact names; a leading `.`
   * matches a domain and its subdomains. Any other Host gets a 404, whatever the environment or gate.
   */
  readonly hosts?: readonly string[]
}

/** Keys whose values are never recorded. */
const SECRET = /pass(word)?|secret|token|authorization|cookie|api[-_]?key/i

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET.test(key) ? '[redacted]' : redact(item, depth + 1)]))
}

/** The `'inspector'` binding: `record()` lets other packages add entries (mail, jobs). */
export function createInspector(limit = 1000) {
  const entries: InspectorEntry[] = []
  return {
    record(type: EntryType, data: Readonly<Record<string, unknown>>): void {
      entries.push({ id: randomUUID(), type, at: Date.now(), requestId: currentContext()?.requestId, data: redact(data) as Record<string, unknown> })
      if (entries.length > limit) entries.splice(0, entries.length - limit)
    },
    list(filter: { readonly type?: string; readonly requestId?: string } = {}): readonly InspectorEntry[] {
      return entries.filter((entry) => (filter.type === undefined || entry.type === filter.type) && (filter.requestId === undefined || entry.requestId === filter.requestId)).toReversed()
    },
    /** Drops entries older than `olderThanMs`; returns how many. */
    prune(olderThanMs: number): number {
      const cutoff = Date.now() - olderThanMs
      const before = entries.length
      const kept = entries.filter((entry) => entry.at >= cutoff)
      entries.splice(0, entries.length, ...kept)
      return before - kept.length
    },
    clear(): void {
      entries.length = 0
    },
  }
}

export type Inspector = ReturnType<typeof createInspector>

function dashboard(entries: readonly InspectorEntry[], path: string): string {
  const rows = entries
    .slice(0, 300)
    .map((entry) => `<tr><td>${new Date(entry.at).toISOString()}</td><td>${escapeHtml(entry.type)}</td><td><code>${escapeHtml(entry.requestId ?? '')}</code></td><td><code>${escapeHtml(JSON.stringify(entry.data).slice(0, 400))}</code></td></tr>`)
    .join('')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Factoria inspector</title>
<style>body{font:14px/1.4 system-ui,sans-serif;margin:1.5rem}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:.3rem .5rem;text-align:left;vertical-align:top}code{font-size:12px;word-break:break-all}</style></head>
<body><h1>Inspector</h1><p>JSON: <a href="${path}/entries">${path}/entries</a> (filter with <code>?type=query</code>)</p>
<table><thead><tr><th>Time</th><th>Type</th><th>Request</th><th>Data</th></tr></thead><tbody>${rows}</tbody></table></body></html>`
}

const inspectorPlugin = definePlugin<InspectorOptions>({
  name: '@factoria-js/inspector',
  requires: { plugins: ['@factoria-js/http'] },
  boot({ app, config, container, extend, hooks }) {
    const inspector = createInspector(config.limit ?? 1000)
    container.instance('inspector' as never, inspector as never)
    const path = config.path ?? '/_inspector'
    const local = app.env === 'local'
    if (local || config.recordInProduction === true) {
      // http:response is a filter: record, then hand the response back unchanged.
      hooks.filter('http:response' as never, ((response: Response, ctx: HttpContext) => {
        if (!ctx.url.pathname.startsWith(path)) inspector.record('request', { method: ctx.method, path: ctx.url.pathname, status: response.status, durationMs: Date.now() - (currentContext()?.startedAt ?? Date.now()) })
        return response
      }) as never)
      hooks.on('http:error' as never, ((error: unknown) => {
        inspector.record('exception', { name: error instanceof Error ? error.name : 'Error', message: error instanceof Error ? error.message : String(error), code: (error as { code?: unknown }).code })
      }) as never)
      const queries = {
        start(context: { sql?: string; connection?: string; startedAt?: number }) {
          context.startedAt = performance.now()
        },
        end(context: { sql?: string; connection?: string; startedAt?: number }) {
          inspector.record('query', { connection: context.connection, sql: context.sql, durationMs: Math.round((performance.now() - (context.startedAt ?? performance.now())) * 100) / 100 })
        },
      }
      tracingChannels.dbQuery.subscribe(queries as never)
      hooks.on('app:terminating', () => tracingChannels.dbQuery.unsubscribe(queries as never))
    }

    // Outside `local`: 404 unless the gate allows. 404, not 403, so the tool's presence is not revealed.
    // DNS rebinding: a Host that is neither loopback nor listed in `hosts` gets the same 404 in every environment, before the gate runs.
    const allowed = async (ctx: HttpContext): Promise<void> => {
      if (!hostAllowed(ctx, config.hosts)) throw new FactoriaError('FCT_E040', `No route matches ${ctx.method} ${ctx.url.pathname}.`)
      if (local) return
      if (config.gate !== undefined && (await config.gate(ctx)) === true) return
      throw new FactoriaError('FCT_E040', `No route matches ${ctx.method} ${ctx.url.pathname}.`)
    }
    extend.router((router) => {
      router.get(path, async (ctx) => {
        await allowed(ctx)
        return new Response(dashboard(inspector.list(), path), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
      })
      router.get(`${path}/entries`, async (ctx) => {
        await allowed(ctx)
        const type = typeof ctx.query.type === 'string' ? ctx.query.type : undefined
        return Response.json(inspector.list(type === undefined ? {} : { type }), { headers: { 'cache-control': 'no-store' } })
      })
      router.get(`${path}/queries`, async (ctx) => {
        await allowed(ctx)
        const requestId = typeof ctx.query.requestId === 'string' ? ctx.query.requestId : undefined
        // Only this request's queries by default, so a busy process does not flood the summary.
        const all = inspector.list({ type: 'query' })
        const entries = requestId === undefined ? all.filter((entry) => entry.requestId === undefined || entry.requestId === currentContext()?.requestId) : all.filter((entry) => entry.requestId === requestId)
        const summaries = summarizeQueries(entries)
        return Response.json(
          {
            suspect: summaries.filter((summary) => summary.suspect),
            total: summaries.length,
            top: summaries.slice(0, 25),
          },
          { headers: { 'cache-control': 'no-store' } },
        )
      })
    })

    const prune = {
      kind: 'command' as const,
      name: 'inspector:prune',
      description: 'Delete inspector entries older than --hours (default 24)',
      definition: {
        description: 'Delete inspector entries older than --hours (default 24)',
        flags: { hours: { type: 'string', description: 'Age in hours (default 24)' } },
        async run(context: { readonly flags: Readonly<Record<string, unknown>>; readonly output: { success(text: string): void; result(data: unknown): void } }) {
          const hours = Number(context.flags.hours ?? 24)
          const removed = inspector.prune((Number.isFinite(hours) && hours >= 0 ? hours : 24) * 3_600_000)
          context.output.success(`Pruned ${removed} inspector entr${removed === 1 ? 'y' : 'ies'}`)
          context.output.result({ removed })
          return 0
        },
      },
    }
    extend.command(prune)
  },
})

/** Development inspector. Outside `local`, `/_inspector` is a 404 unless `gate` allows. */
export function inspector(options: InspectorOptions = {}) {
  return inspectorPlugin(options)
}
