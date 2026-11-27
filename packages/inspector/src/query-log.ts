import type { InspectorEntry } from './inspector.ts'

export interface QuerySummary {
  readonly requestId: string | undefined
  readonly connection: string | undefined
  readonly count: number
  readonly totalDurationMs: number
  readonly maxDurationMs: number
  readonly suspect: boolean
  readonly fingerprint: string
  readonly sampleSql: string
}

const normalizeSql = (sql: string): string =>
  sql
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/'(?:[^']|'')*'/g, '?')
    .replace(/"(?:[^"]|"")*"/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\bin\s*\([^)]*\)/gi, 'in (?)')
    .toLowerCase()

/**
 * Summarises query entries by request and SQL shape. A shape seen at least `threshold` times in one
 * request is marked suspect: for example a `select ... where id = ?` repeated once per parent row.
 */
export function summarizeQueries(entries: readonly InspectorEntry[], threshold = 3): readonly QuerySummary[] {
  const groups = new Map<string, { requestId: string | undefined; connection: string | undefined; count: number; totalDurationMs: number; maxDurationMs: number; sampleSql: string }>()
  for (const entry of entries) {
    if (entry.type !== 'query') continue
    const sql = typeof entry.data.sql === 'string' ? entry.data.sql : ''
    if (sql === '') continue
    const connection = typeof entry.data.connection === 'string' ? entry.data.connection : undefined
    const fingerprint = `${entry.requestId ?? ''}\n${connection ?? ''}\n${normalizeSql(sql)}`
    const current = groups.get(fingerprint) ?? { requestId: entry.requestId, connection, count: 0, totalDurationMs: 0, maxDurationMs: 0, sampleSql: sql }
    const duration = typeof entry.data.durationMs === 'number' ? entry.data.durationMs : 0
    current.count += 1
    current.totalDurationMs += duration
    current.maxDurationMs = Math.max(current.maxDurationMs, duration)
    groups.set(fingerprint, current)
  }
  return [...groups.entries()]
    .map(([fingerprint, group]) => ({
      requestId: group.requestId,
      connection: group.connection,
      count: group.count,
      totalDurationMs: Math.round(group.totalDurationMs * 100) / 100,
      maxDurationMs: Math.round(group.maxDurationMs * 100) / 100,
      suspect: group.count >= threshold,
      fingerprint: fingerprint.split('\n')[2] ?? group.sampleSql,
      sampleSql: group.sampleSql,
    }))
    .toSorted((a, b) => b.count - a.count || b.totalDurationMs - a.totalDurationMs)
}
