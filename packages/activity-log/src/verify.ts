import { FactoriaError } from '@factoria-js/core'
import type { DbValue, Row } from '@factoria-js/database/contracts'
import type { ActivityChainBreak, ActivityChainReport, VerifyActivityChainOptions } from './contracts.ts'
import { DEFAULT_ACTIVITY_TABLE } from './migration.ts'
import { chainBody, chainHash } from './chain.ts'
import { toInstant } from './service.ts'

const DEFAULT_BATCH = 500
const MAX_BATCH = 1000

function rowValues(row: Row): Record<string, DbValue | undefined> {
  return row as Record<string, DbValue | undefined>
}

/**
 * Re-computes the hash chain of the table and reports the first entry that does not match. Walks entries by id in batches,
 * so a long log is never loaded whole. Entries without a hash (written before `hashChain` was on) are skipped, and the
 * first hashed entry is checked against its stored `prev_hash` only.
 * @throws FactoriaError FCT_E024 for a bad `batchSize`, `from` or `to`.
 */
export async function verifyActivityChain(options: VerifyActivityChainOptions): Promise<ActivityChainReport> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH) {
    throw new FactoriaError('FCT_E024', `verifyActivityChain: batchSize must be an integer from 1 to ${MAX_BATCH}.`)
  }
  for (const [name, value] of [['from', options.from], ['to', options.to]] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new FactoriaError('FCT_E024', `verifyActivityChain: ${name} must be a positive integer id.`)
  }
  const table = options.table ?? DEFAULT_ACTIVITY_TABLE
  const db = options.database()
  let prevHash: string | null = null
  let checked = 0
  let cursor = 0
  let anchored = false

  // The entry just before `from` anchors the chain: read its hash so the first checked entry links to it.
  if (options.from !== undefined) {
    const before = await db.from(table).where('id', '<', options.from).orderBy('id', 'desc').first()
    prevHash = typeof before?.hash === 'string' ? before.hash : null
    anchored = prevHash !== null
  }

  for (;;) {
    let query = db.from(table).where('id', '>', cursor).orderBy('id', 'asc').limit(batchSize)
    if (options.to !== undefined) query = query.where('id', '<=', options.to)
    const rows = await query.get()
    for (const row of rows) {
      const values = rowValues(row)
      const id = Number(values.id)
      cursor = id
      if (values.hash === undefined || values.hash === null) {
        if (anchored) return fail(id, 'missing-hash', checked)
        continue
      }
      const stored = typeof values.hash === 'string' ? values.hash : ''
      const linked = values.prev_hash === undefined || values.prev_hash === null ? null : String(values.prev_hash)
      // prevHash starts as null, so a full-table check requires the first hashed row to have no predecessor:
      // deleting the head of the chain then breaks this link.
      if (linked !== prevHash) return fail(id, 'link', checked)
      const expected = chainHash(options.key, linked, chainBody(values, toInstant(values.created_at).epochMilliseconds))
      if (expected !== stored) return fail(id, 'hash', checked)
      prevHash = stored
      anchored = true
      checked += 1
    }
    if (rows.length < batchSize) break
    if (options.to !== undefined && cursor >= options.to) break
  }
  return { ok: true, checked }
}

function fail(id: number, reason: ActivityChainBreak, checked: number): ActivityChainReport {
  return { ok: false, checked, firstBad: { id, reason } }
}
