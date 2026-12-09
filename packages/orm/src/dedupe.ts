/**
 * `Model.dedupe()` / `Model.restoreDeduped()`. Duplicates are found with a grouped subquery (the kept
 * MIN/MAX primary key per key, then every other id): no self-join. Losers are removed in chunks, each
 * chunk's tag entries written in the same transaction as its removal, so every removed row can be restored.
 */
import { randomUUID } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { Database, DbValue, Row, Transaction } from '@factoria-js/database'
import { snakeCase } from '@factoria-js/support'
import type { DedupeOptions, DedupeResult, ModelDefinition, QueryClient } from './contracts.ts'
import { deserialize, historyTableOf, sensitiveAttributes, writeDedupeTags, writeRestoreMark } from './history.ts'
import { encryptedAttributes } from './encryption.ts'

type Writer = Pick<Database, 'from' | 'dialect'> | Pick<Transaction, 'from' | 'dialect'>

function columnOf(definition: ModelDefinition, attribute: string): string {
  const meta = definition.columns[attribute]
  if (meta === undefined) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${attribute}".`)
  return meta.column ?? snakeCase(attribute)
}

/** Runs `work` in a transaction when the client can open one (a savepoint inside a transaction). */
function atomically<T>(client: QueryClient, work: (writer: Writer) => Promise<T>): Promise<T> {
  const transaction = (client as { transaction?: unknown }).transaction
  if (typeof transaction !== 'function') return work(client)
  return (client as unknown as Pick<Database, 'transaction'>).transaction((trx) => work(trx))
}

export async function dedupeRows(model: string, definition: ModelDefinition, client: QueryClient, options: DedupeOptions): Promise<DedupeResult> {
  if (options.by.length === 0) throw new FactoriaError('FCT_E082', `${model}.dedupe() needs at least one "by" attribute.`)
  const keep = options.keep ?? 'min'
  if (keep !== 'min' && keep !== 'max') throw new FactoriaError('FCT_E082', `${model}.dedupe(): keep must be 'min' or 'max', got ${JSON.stringify(keep)}.`)
  const chunkSize = options.chunkSize ?? 1000
  if (!Number.isInteger(chunkSize) || chunkSize < 1) throw new FactoriaError('FCT_E082', `${model}.dedupe(): chunkSize must be a positive integer.`)
  if (definition.softDeletes === undefined && options.force !== true && options.dryRun !== true) {
    throw new FactoriaError('FCT_E082', `${model}.dedupe() would delete rows for good: "${definition.table}" does not soft-delete. Pass { force: true } to delete them (a snapshot is kept for restoreDeduped()), or { dryRun: true } to count.`)
  }
  // A hard delete's snapshot would hold ciphertext, and restoring it would need the key history; refuse it outright.
  if (definition.softDeletes === undefined && options.dryRun !== true && encryptedAttributes(definition).length > 0) {
    throw new FactoriaError('FCT_E082', `${model}.dedupe({ force: true }) would copy encrypted columns (${encryptedAttributes(definition).join(', ')}) into the history table. Add soft deletes to "${definition.table}", or pass { dryRun: true } to count.`)
  }
  // A hard delete keeps whole-row snapshots for restoreDeduped(); never copy secrets there without an explicit opt-in.
  if (definition.softDeletes === undefined && options.dryRun !== true && options.snapshotSensitive !== true) {
    const sensitive = sensitiveAttributes(definition)
    if (sensitive.length > 0) {
      throw new FactoriaError('FCT_E082', `${model}.dedupe({ force: true }) would copy sensitive attributes (${sensitive.join(', ')}) into the history table in plain text for restoreDeduped(). Pass { snapshotSensitive: true } if that table is protected like "${definition.table}", or add soft deletes to the model.`)
    }
  }
  const dialect = client.dialect
  const q = (name: string): string => dialect.quoteIdentifier(name)
  const pk = columnOf(definition, definition.primaryKey)
  const by = options.by.map((attribute) => columnOf(definition, attribute))
  // Live rows with a full key: a null never equals another null, so such rows are never duplicates.
  const live = [...(definition.softDeletes === undefined ? [] : [`${q(columnOf(definition, definition.softDeletes))} is null`]), ...by.map((column) => `${q(column)} is not null`)].join(' and ')
  const grouped = `from ${q(definition.table)} where ${live} group by ${by.map(q).join(', ')}`
  const losers = `${live} and ${q(pk)} not in (select ${keep}(${q(pk)}) ${grouped})`
  const alias = dialect.subqueryAlias?.(q('duplicate_groups')) ?? `as ${q('duplicate_groups')}`

  const counted = await client.from(definition.table).whereRaw(losers).count()
  const groupRows = await (client as unknown as Pick<Database, 'query'>).query(`select count(*) as ${q('groups')} from (select 1 as ${q('one')} ${grouped} having count(*) > 1) ${alias}`)
  const groups = Number(groupRows.rows[0]?.groups ?? 0)
  if (options.dryRun === true || counted === 0) return { groups, removed: options.dryRun === true ? counted : 0, tag: undefined }

  const tag = randomUUID()
  // Milliseconds survive every engine's timestamp precision, so restore can match this exact time.
  const deletedAt = definition.softDeletes === undefined ? undefined : Temporal.Instant.fromEpochMilliseconds(Date.now())
  let removed = 0
  for (;;) {
    // Each round removes what it read, so the next read starts over on the remaining losers.
    const chunk = await client.from(definition.table).whereRaw(losers).orderBy(pk).limit(chunkSize).get()
    if (chunk.length === 0) break
    const ids = chunk.map((row) => row[pk] as DbValue)
    await atomically(client, async (writer) => {
      await writeDedupeTags(writer, definition, tag, chunk.map((row) => ({ id: row[pk] as DbValue, snapshot: deletedAt === undefined ? row : undefined })), deletedAt)
      if (deletedAt === undefined) await writer.from(definition.table).whereIn(pk, ids).delete()
      else await writer.from(definition.table).whereIn(pk, ids).update({ [columnOf(definition, definition.softDeletes!)]: deletedAt })
    })
    removed += chunk.length
  }
  return { groups, removed, tag }
}

export async function restoreDedupedRows(model: string, definition: ModelDefinition, client: QueryClient, tag: string): Promise<number> {
  if (typeof tag !== 'string' || tag === '') throw new FactoriaError('FCT_E082', `${model}.restoreDeduped() needs the tag dedupe() returned.`)
  const table = historyTableOf(definition)
  const entries = await client.from(table).where('table_name', definition.table).where('batch', tag).get()
  if (entries.some((entry) => entry.event === 'restoreDeduped')) return 0
  const tagged = entries.filter((entry) => entry.event === 'dedupe')
  if (tagged.length === 0) return 0
  const pk = columnOf(definition, definition.primaryKey)
  return atomically(client, async (writer) => {
    let restored = 0
    for (let start = 0; start < tagged.length; start += 1000) {
      const chunk = tagged.slice(start, start + 1000)
      if (definition.softDeletes !== undefined) {
        // Only rows still carrying the deletion time dedupe set: a row restored or deleted again since stays as it is.
        const column = columnOf(definition, definition.softDeletes)
        const deletedAt = Temporal.Instant.from(JSON.parse(String(chunk[0]!.new_value)) as string)
        const ids = chunk.map((entry) => deserialize(definition, pk, entry.record_id))
        restored += await writer.from(definition.table).whereIn(pk, ids).where(column, deletedAt).update({ [column]: null })
        continue
      }
      // Deleted for good: insert the snapshots back, skipping ids that exist again.
      const snapshots = chunk.map((entry) => JSON.parse(String(entry.old_value)) as Record<string, unknown>)
      const existing = new Set((await writer.from(definition.table).whereIn(pk, snapshots.map((snapshot) => deserialize(definition, pk, snapshot[pk]))).get()).map((row: Row) => String(row[pk])))
      const rows = snapshots
        .filter((snapshot) => !existing.has(String(snapshot[pk])))
        .map((snapshot) => Object.fromEntries(Object.entries(snapshot).map(([column, value]) => [column, deserialize(definition, column, value)])))
      if (rows.length > 0) await writer.from(definition.table).insert(rows)
      restored += rows.length
    }
    await writeRestoreMark(writer, definition, tag, restored)
    return restored
  })
}
