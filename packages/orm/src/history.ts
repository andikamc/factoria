/**
 * Change history (opt-in per model with `Model.define(…, { history: true })`): one `model_changes`
 * row per changed column, written after the user's write. Recording never fails or rolls back that
 * write: errors are logged as FCT_E121 and the write stands.
 */
import { randomUUID } from 'node:crypto'
import { FactoriaError, currentContext, redact } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'
import type { Database, DbValue, Migration, Row, SchemaBuilder, Transaction } from '@factoria-js/database'
import { snakeCase } from '@factoria-js/support'
import { ENCRYPTED_MARK, encryptedAttributes, readColumn } from './encryption.ts'
import type { HistoryEvent, HistoryOptions, ModelDefinition, QueryClient } from './contracts.ts'

export const DEFAULT_HISTORY_TABLE = 'model_changes'
const DEFAULT_LIMIT = 1000
const INSERT_CHUNK = 100
const REDACTED = '[REDACTED]'
/** The key core's `setActor()` stores the request's actor under. */
const ACTOR = Symbol.for('factoria.context.actor')

export interface ResolvedHistory {
  readonly table: string
  readonly limit: number
  readonly redacted: ReadonlySet<string>
  /** Encrypted attributes: recorded as ENCRYPTED_MARK, never as their values or ciphertext. */
  readonly encrypted: ReadonlySet<string>
  readonly actor: HistoryOptions['actor']
}

const configs = new WeakMap<ModelDefinition, ResolvedHistory>()

/** Called by `Model.define`: resolves the `history` option once per model. */
export function registerHistory(definition: ModelDefinition, option: boolean | HistoryOptions | undefined): void {
  if (option === undefined || option === false) return
  const options: HistoryOptions = option === true ? {} : option
  const attributes = Object.keys(definition.columns)
  for (const attribute of options.redact ?? []) {
    if (!Object.hasOwn(definition.columns, attribute)) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${attribute}" to redact in its history.`)
  }
  // Names the logger treats as secret (password, token, secret, …) are redacted without being listed.
  const probe = redact(Object.fromEntries(attributes.map((attribute) => [attribute, 0]))) as Record<string, unknown>
  const redacted = new Set([...(options.redact ?? []), ...attributes.filter((attribute) => probe[attribute] !== 0)])
  const limit = options.limit ?? DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 0) throw new FactoriaError('FCT_E082', `${definition.table}: history limit must be a non-negative integer, got ${String(limit)}.`)
  configs.set(definition, { table: options.table ?? DEFAULT_HISTORY_TABLE, limit, redacted, encrypted: new Set(encryptedAttributes(definition)), actor: options.actor })
}

export function historyOf(definition: ModelDefinition): ResolvedHistory | undefined {
  return configs.get(definition)
}

/** JSON-safe form of an attribute value: bigint as text, Temporal as ISO text, bytes as base64. */
export function serialize(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Temporal.Instant || value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime) return value.toString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  return value
}

function encode(history: ResolvedHistory, attribute: string, value: unknown): string | null {
  if (value === undefined) return null
  // Old and new values of an encrypted column are both recorded as [ENCRYPTED]; null stays null.
  if (history.encrypted.has(attribute)) return value === null ? null : JSON.stringify(ENCRYPTED_MARK)
  return JSON.stringify(history.redacted.has(attribute) ? REDACTED : serialize(value))
}

function columnOf(definition: ModelDefinition, attribute: string): string {
  return definition.columns[attribute]?.column ?? snakeCase(attribute)
}

function isTransaction(client: QueryClient): client is Pick<Transaction, 'from' | 'dialect' | 'transaction'> {
  return 'committed' in client && typeof (client as { transaction?: unknown }).transaction === 'function'
}

function resolveActor(history: ResolvedHistory): { readonly id: string | null; readonly type: string | null } {
  const value: unknown = history.actor !== undefined ? history.actor() : currentContext()?.locals.get(ACTOR)
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return { id: String(value), type: null }
  if (typeof value === 'object' && value !== null && 'id' in value) {
    const { id, type } = value as { id: unknown; type?: unknown }
    return { id: id === null || id === undefined ? null : String(id), type: typeof type === 'string' ? type : null }
  }
  return { id: null, type: null }
}

/** Logs a history failure; the write it belonged to is kept. */
export function reportHistoryFailure(definition: ModelDefinition, cause: unknown, logger: Logger | undefined): void {
  const reason = cause instanceof Error ? cause.message : String(cause)
  const error = new FactoriaError('FCT_E121', `Change history for "${definition.table}" was not recorded: ${reason}. The write itself was kept.`, { cause, meta: { table: definition.table } })
  if (logger !== undefined) logger.error({ code: 'FCT_E121', table: definition.table, err: error }, error.message)
  else process.emitWarning(error.message, { code: 'FCT_E121' })
}

/** One written record: its primary key and, per attribute, `[old, new]`. */
export interface ChangeEntry {
  readonly recordId: unknown
  readonly changes: ReadonlyMap<string, readonly [unknown, unknown]>
}

type Summary = { readonly rows: number; readonly values: Readonly<Record<string, unknown>> | undefined }

async function write(client: QueryClient, definition: ModelDefinition, history: ResolvedHistory, event: HistoryEvent, entries: readonly ChangeEntry[], summary: Summary | undefined, logger: Logger | undefined): Promise<void> {
  try {
    const actor = resolveActor(history)
    const base = { table_name: definition.table, event, actor_id: actor.id, actor_type: actor.type, batch: randomUUID(), changed_at: Temporal.Now.instant() }
    const rows: Record<string, DbValue>[] = []
    for (const entry of entries) {
      const recordId = entry.recordId === null || entry.recordId === undefined ? null : String(entry.recordId)
      for (const [attribute, [before, after]] of entry.changes) {
        rows.push({ ...base, record_id: recordId, column_name: columnOf(definition, attribute), old_value: encode(history, attribute, before ?? null), new_value: encode(history, attribute, after ?? null) })
      }
    }
    if (summary !== undefined) {
      const values = summary.values === undefined ? null : Object.fromEntries(Object.entries(summary.values).map(([attribute, value]) => [attribute, history.encrypted.has(attribute) ? ENCRYPTED_MARK : history.redacted.has(attribute) ? REDACTED : serialize(value)]))
      rows.push({ ...base, record_id: null, column_name: null, old_value: null, new_value: JSON.stringify({ rows: summary.rows, values }) })
    }
    if (rows.length === 0) return
    const insertAll = async (target: Pick<Database, 'from'> | Pick<Transaction, 'from'>): Promise<void> => {
      for (let start = 0; start < rows.length; start += INSERT_CHUNK) await target.from(history.table).insert(rows.slice(start, start + INSERT_CHUNK))
    }
    // Inside a transaction a failed statement would abort it on PostgreSQL: a savepoint keeps the
    // failure to the history insert, and the history still rolls back with the user's transaction.
    if (isTransaction(client)) await client.transaction((savepoint) => insertAll(savepoint))
    else await insertAll(client)
  } catch (error) {
    reportHistoryFailure(definition, error, logger)
  }
}

/** Records model writes (save, delete, restore, upsert rows). Never throws. */
export function recordChanges(client: QueryClient, definition: ModelDefinition, event: HistoryEvent, entries: readonly ChangeEntry[], logger: Logger | undefined): Promise<void> {
  const history = historyOf(definition)
  if (history === undefined) return Promise.resolve()
  return write(client, definition, history, event, entries.filter((entry) => entry.changes.size > 0), undefined, logger)
}

/** Records a summary instead of per-row entries (a bulk write above the limit). Never throws. */
export function recordSummary(client: QueryClient, definition: ModelDefinition, event: HistoryEvent, rows: number, values: Readonly<Record<string, unknown>> | undefined, logger: Logger | undefined): Promise<void> {
  const history = historyOf(definition)
  if (history === undefined) return Promise.resolve()
  return write(client, definition, history, event, [], { rows, values }, logger)
}

/** The changed attributes between two values per attribute (compared in their JSON form). */
function diff(attributes: readonly string[], oldOf: (attribute: string) => unknown, newOf: (attribute: string) => unknown): Map<string, readonly [unknown, unknown]> {
  const changes = new Map<string, readonly [unknown, unknown]>()
  for (const attribute of attributes) {
    const old = oldOf(attribute) ?? null
    const next = newOf(attribute) ?? null
    if (JSON.stringify(serialize(old)) !== JSON.stringify(serialize(next))) changes.set(attribute, [old, next])
  }
  return changes
}

/**
 * Entries for a bulk write from the rows read before it: `values` are the new attribute values,
 * or undefined for a delete (every attribute becomes null).
 */
export function bulkEntries(definition: ModelDefinition, attributes: readonly string[], before: readonly Row[], values: Readonly<Record<string, unknown>> | undefined): ChangeEntry[] {
  const pk = columnOf(definition, definition.primaryKey)
  return before.map((row) => ({
    recordId: row[pk],
    changes: diff(attributes, (attribute) => readColumn(definition, attribute, row[columnOf(definition, attribute)]), (attribute) => (values === undefined ? null : values[attribute])),
  }))
}

/** One entry from attribute values before (empty for an insert) and after a model write. */
export function changeEntry(definition: ModelDefinition, recordId: unknown, before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): ChangeEntry {
  return { recordId, changes: diff(Object.keys(definition.columns), (attribute) => before[attribute], (attribute) => after[attribute]) }
}

/** One entry from a row before (undefined when it was inserted) and after a write. */
export function rowEntry(definition: ModelDefinition, attributes: readonly string[], before: Row | undefined, after: Row): ChangeEntry {
  return {
    recordId: after[columnOf(definition, definition.primaryKey)],
    changes: diff(attributes, (attribute) => (before === undefined ? undefined : readColumn(definition, attribute, before[columnOf(definition, attribute)])), (attribute) => readColumn(definition, attribute, after[columnOf(definition, attribute)])),
  }
}

/** Attributes whose values must never be copied into the history table. */
export function sensitiveAttributes(definition: ModelDefinition): readonly string[] {
  const configured = historyOf(definition)
  if (configured !== undefined) return [...configured.redacted]
  const attributes = Object.keys(definition.columns)
  const probe = redact(Object.fromEntries(attributes.map((attribute) => [attribute, 0]))) as Record<string, unknown>
  return attributes.filter((attribute) => probe[attribute] !== 0)
}

/** Table that holds the history and the dedupe tags of `definition`. */
export function historyTableOf(definition: ModelDefinition): string {
  return historyOf(definition)?.table ?? DEFAULT_HISTORY_TABLE
}

/**
 * Writes the tag entries of one dedupe chunk: per removed row its id and the deletion time, or a full
 * snapshot when it is deleted for good. Throws: a dedupe never removes rows it could not tag.
 */
export async function writeDedupeTags(target: Pick<Database, 'from'> | Pick<Transaction, 'from'>, definition: ModelDefinition, tag: string, removed: readonly { readonly id: DbValue; readonly snapshot: Row | undefined }[], deletedAt: Temporal.Instant | undefined): Promise<void> {
  const history = historyOf(definition)
  const actor = history === undefined ? resolveActor({ table: DEFAULT_HISTORY_TABLE, limit: DEFAULT_LIMIT, redacted: new Set(), encrypted: new Set(), actor: undefined }) : resolveActor(history)
  const changedAt = Temporal.Now.instant()
  const rows: Record<string, DbValue>[] = removed.map(({ id, snapshot }) => ({
    table_name: definition.table,
    record_id: String(id),
    event: 'dedupe',
    column_name: definition.softDeletes ?? null,
    old_value: snapshot === undefined ? null : JSON.stringify(Object.fromEntries(Object.entries(snapshot).map(([column, value]) => [column, serialize(value)]))),
    new_value: deletedAt === undefined ? null : JSON.stringify(deletedAt.toString()),
    actor_id: actor.id,
    actor_type: actor.type,
    batch: tag,
    changed_at: changedAt,
  }))
  const table = historyTableOf(definition)
  for (let start = 0; start < rows.length; start += INSERT_CHUNK) await target.from(table).insert(rows.slice(start, start + INSERT_CHUNK))
}

/** Marks a dedupe tag as restored, so a second restore changes nothing. Throws. */
export async function writeRestoreMark(target: Pick<Database, 'from'> | Pick<Transaction, 'from'>, definition: ModelDefinition, tag: string, restored: number): Promise<void> {
  const history = historyOf(definition)
  const actor = history === undefined ? { id: null, type: null } : resolveActor(history)
  await target.from(historyTableOf(definition)).insert({
    table_name: definition.table,
    record_id: null,
    event: 'restoreDeduped',
    column_name: null,
    old_value: null,
    new_value: JSON.stringify({ rows: restored }),
    actor_id: actor.id,
    actor_type: actor.type,
    batch: tag,
    changed_at: Temporal.Now.instant(),
  })
}

/** A snapshot value back to what the column takes (`serialize` in reverse). */
export function deserialize(definition: ModelDefinition, column: string, value: unknown): DbValue {
  if (value === null || value === undefined) return null
  const meta = Object.entries(definition.columns).find(([attribute, candidate]) => (candidate.column ?? snakeCase(attribute)) === column)?.[1]
  if (typeof value !== 'string' || meta === undefined) return value as DbValue
  switch (meta.type) {
    case 'timestamptz':
      return Temporal.Instant.from(value)
    case 'date':
      return Temporal.PlainDate.from(value)
    case 'datetime':
      return Temporal.PlainDateTime.from(value)
    case 'binary':
      return new Uint8Array(Buffer.from(value, 'base64'))
    case 'increments':
    case 'integer':
      return /^-?\d+$/.test(value) ? Number(value) : value
    case 'bigInteger':
    case 'bigIncrements':
      return /^-?\d+$/.test(value) ? (Number.isSafeInteger(Number(value)) ? Number(value) : BigInt(value)) : value
    default:
      return value
  }
}

function defineTable(schema: SchemaBuilder, table: string): SchemaBuilder {
  return schema
    .createTable(table, (t) => {
      t.bigIncrements('id')
      t.string('table_name', 191)
      t.string('record_id', 191).nullable()
      t.string('event', 32)
      t.string('column_name', 191).nullable()
      t.text('old_value').nullable()
      t.text('new_value').nullable()
      t.string('actor_id', 191).nullable()
      t.string('actor_type', 64).nullable()
      t.string('batch', 36)
      t.timestamptz('changed_at')
    })
    .createIndex(table, ['table_name', 'record_id'], { name: `${table}_record` })
}

/** A migration that creates the change-history table: `export default modelChangesMigration()`. */
export function modelChangesMigration(table: string = DEFAULT_HISTORY_TABLE): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      defineTable(schema, table)
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema.dropTable(table)
    },
  })
}

/** Creates the change-history table when it does not exist yet (tests, deploy scripts). */
export async function createModelChangesTable(db: Database, table: string = DEFAULT_HISTORY_TABLE): Promise<void> {
  if (await db.schema.hasTable(table)) return
  const before = db.schema.toSQL().length
  defineTable(db.schema, table)
  const statements = db.schema.toSQL().slice(before)
  try {
    for (const statement of statements) await db.rawQuery(statement)
  } catch (error) {
    // Another process may have created it between the check and the statement.
    if (!(await db.schema.hasTable(table))) throw error
  }
}
