/**
 * Staged imports: stage → validate → commit, with resume and rollback.
 *
 * - stage: source rows are written to `import_batch_rows` in chunks (constant memory), one row per record, with
 *   the record's line in the file. A source that breaks off fails the batch for good (`stage_failed`).
 * - validate: each row runs the definition's schema; failures are kept per row and the batch goes on.
 *   Rows repeating a key already seen earlier in the batch are rejected too (found with one grouped query).
 * - commit: valid rows are written in chunks, each chunk in one transaction together with its row statuses,
 *   the batch's counters and lease, and its `import_row_changes` (the previous row for an update, the id for a
 *   create, and the post-import row). A crash loses at most the chunk in flight; `commit()` again continues.
 * - rollback: newest change first, updated rows get their previous values, created rows are deleted
 *   (soft-deleted when the model soft-deletes). A row changed since the import refuses the rollback
 *   (FCT_E129) unless `{ force: true }`; the check runs over every change before anything is written.
 *
 * State machine: every transition is ONE conditional `update … where id = ? and status in (<expected>)`, and a
 * transition that changes no row is refused. The busy states (`validating`, `committing`, `rolling_back`) hold a
 * lease (`locked_by`, `locked_at`), refreshed inside every chunk transaction; only a lease older than `lockMs`
 * (its worker died) may be taken over. So commit and rollback can never run at the same time.
 */
import { createHash, randomUUID } from 'node:crypto'
import { FactoriaError, currentActor } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'
import type { Database, DbValue, Row, Transaction } from '@factoria-js/database'
import type { ModelCtor, ModelDefinition } from '@factoria-js/orm'
import type { ImportBatch, ImportBatchStatus, ImportDefinition, ImportInput, ImportSource, RejectedRow, RollbackResult } from './contracts.ts'
import { rowsOf } from './sources.ts'
import type { CsvOptions } from './sources.ts'
import { columnOf, deserialize, rowJson, sameJson, serialize, typeOfColumn } from './util.ts'

export const IMPORT_TABLES = { batches: 'import_batches', rows: 'import_batch_rows', changes: 'import_row_changes' } as const
const STAGE_CHUNK = 500
const CONFLICT = Symbol('chunk claimed elsewhere')
const LEASE_LOST = Symbol('lease lost')

type Writer = Pick<Database, 'from' | 'dialect'> | Pick<Transaction, 'from' | 'dialect'>

export function defineImport<M extends ModelCtor>(input: ImportInput<M>): ImportDefinition<M> {
  const definition = input.target.definition
  if (input.key.length === 0) throw new FactoriaError('FCT_E082', `Import "${input.name}" needs at least one key attribute.`)
  for (const attribute of input.key) columnOf(definition, attribute)
  const chunkSize = input.chunkSize ?? 500
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 5000) throw new FactoriaError('FCT_E082', `Import "${input.name}": chunkSize must be 1–5000.`)
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(input.name)) throw new FactoriaError('FCT_E082', `Import name "${input.name}" must be 1–120 letters, digits, _ . : -.`)
  return Object.freeze({ kind: 'import' as const, name: input.name, columns: input.columns, key: [...input.key], target: input.target, mode: input.mode ?? 'upsert', chunkSize })
}

/** Plans the three import tables on the schema builder. Row payloads are `json`: large on every engine. */
export function planImportTables(db: Database): void {
  db.schema
    .createTable(IMPORT_TABLES.batches, (t) => {
      t.string('id', 36).primary()
      t.string('name', 120)
      t.string('owner_id', 191).nullable()
      t.string('status', 16)
      t.string('locked_by', 36).nullable()
      t.timestamptz('locked_at').nullable()
      t.integer('total').default(0)
      t.integer('valid_count').default(0)
      t.integer('rejected_count').default(0)
      t.integer('committed_count').default(0)
      t.text('error').nullable()
      t.timestamptz('created_at')
      t.timestamptz('updated_at')
    })
    .createIndex(IMPORT_TABLES.batches, ['status', 'updated_at'], { name: `${IMPORT_TABLES.batches}_status_updated` })
    .createIndex(IMPORT_TABLES.batches, ['owner_id', 'created_at'], { name: `${IMPORT_TABLES.batches}_owner_created` })
    .createTable(IMPORT_TABLES.rows, (t) => {
      t.bigIncrements('id')
      t.string('batch_id', 36)
      t.integer('line')
      // json: MySQL/MariaDB `json` holds up to 1 GB, PostgreSQL `jsonb`, SQLite text. `text` would cap a row at 64 KB on MySQL.
      t.json('data')
      t.json('parsed').nullable()
      t.string('key_hash', 64).nullable()
      t.string('status', 16)
      t.json('errors').nullable()
    })
    .createIndex(IMPORT_TABLES.rows, ['batch_id', 'status', 'id'], { name: `${IMPORT_TABLES.rows}_batch_status` })
    .createTable(IMPORT_TABLES.changes, (t) => {
      t.bigIncrements('id')
      t.string('batch_id', 36)
      t.integer('line')
      t.string('record_id', 191)
      t.string('action', 16)
      t.json('before_values').nullable()
      t.json('after_values')
      t.timestamptz('reverted_at').nullable()
      t.timestamptz('created_at')
    })
    .createIndex(IMPORT_TABLES.changes, ['batch_id', 'id'], { name: `${IMPORT_TABLES.changes}_batch` })
}

/** Creates the import tables that are missing. */
export async function createImportTables(db: Database): Promise<void> {
  if ((await db.schema.hasTable(IMPORT_TABLES.batches)) && (await db.schema.hasTable(IMPORT_TABLES.rows)) && (await db.schema.hasTable(IMPORT_TABLES.changes))) return
  const before = db.schema.toSQL().length
  planImportTables(db)
  for (const statement of db.schema.toSQL().slice(before)) {
    try {
      await db.rawQuery(statement)
    } catch (error) {
      // A table or index that already exists (created by another process, or by a partial earlier run).
      if (!/already exists|duplicate/i.test(error instanceof Error ? error.message : String(error))) throw error
    }
  }
}

export interface ImportsOptions {
  readonly database: () => Database
  readonly logger?: Logger
  /** Called after each committed chunk (progress), with the rows committed so far. */
  readonly onProgress?: (batch: { readonly id: string; readonly committed: number }) => void | Promise<void>
  /** Called before each commit chunk's transaction; throwing stops the commit (the batch becomes `failed`, resumable). */
  readonly beforeChunk?: (batch: { readonly id: string; readonly committed: number }) => void | Promise<void>
  /** A busy batch (validating, committing, rolling back) whose lease is older than this may be taken over. Default 10 min. */
  readonly lockMs?: number
  /** Limits for CSV sources: fields per record (default 10 000) and bytes per field (default 1 MB). */
  readonly csv?: CsvOptions
}

/** Who is asking. With `user`, a batch of another owner is "not found" (FCT_E073); without it, no check is made. */
export interface BatchOwner {
  readonly user?: string | number
}

export interface Imports {
  register(...definitions: readonly ImportDefinition[]): void
  /**
   * Stages a source into a new batch owned by `owner.user` (default `currentActor()?.id`). A source that breaks
   * off (bad CSV, bad JSON, a reader error) fails the batch for good with FCT_E127: stage it again.
   */
  stage(definition: ImportDefinition, source: ImportSource, owner?: BatchOwner): Promise<ImportBatch>
  /** Validates staged rows; the batch goes on past invalid rows. */
  validate(batchId: string, owner?: BatchOwner): Promise<ImportBatch>
  /** Commits valid rows in chunks (validates first when needed). Run it again to resume a `failed` commit. */
  commit(batchId: string, owner?: BatchOwner): Promise<ImportBatch>
  /** stage + validate + commit. */
  run(definition: ImportDefinition, source: ImportSource, owner?: BatchOwner): Promise<ImportBatch>
  find(batchId: string, owner?: BatchOwner): Promise<ImportBatch | undefined>
  /** The rejected rows with their errors, streamed in line order. */
  rejectedRows(batchId: string, owner?: BatchOwner): AsyncIterable<RejectedRow>
  /** Reverses a batch newest-first. FCT_E129 when rows changed since (unless `force`), or when the batch is busy or has nothing committed. */
  rollback(batchId: string, options?: BatchOwner & { readonly force?: boolean }): Promise<RollbackResult>
  /**
   * Deletes the staged rows (`import_batch_rows`) of finished batches — committed, rolled back, stage failed, and
   * staging batches abandoned since — last updated before `olderThan`. Change history (`import_row_changes`) is
   * kept, so rollback still works. Returns how many batches and rows were pruned.
   */
  pruneBatches(options: { readonly olderThan: Temporal.Instant }): Promise<{ readonly batches: number; readonly rows: number }>
}

function toBatch(row: Row): ImportBatch {
  return {
    id: String(row.id),
    name: String(row.name),
    owner: row.owner_id === null || row.owner_id === undefined ? null : String(row.owner_id),
    status: String(row.status) as ImportBatchStatus,
    total: Number(row.total ?? 0),
    valid: Number(row.valid_count ?? 0),
    rejected: Number(row.rejected_count ?? 0),
    committed: Number(row.committed_count ?? 0),
    error: row.error === null || row.error === undefined ? null : String(row.error),
  }
}

function batchError(message: string, meta: Record<string, unknown> = {}, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E127', message, { expose: true, meta, ...(cause === undefined ? {} : { cause }) })
}

function notFound(batchId: string): FactoriaError {
  return new FactoriaError('FCT_E073', `Import batch ${batchId} was not found.`, { expose: true })
}

function keyHash(values: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values.map((value) => serialize(value ?? null)))).digest('hex')
}

/** `(k1 = ? and k2 = ?) or (…)` over the target's key columns, values bound. */
function keyCondition(writer: Writer, columns: readonly string[], keys: readonly (readonly DbValue[])[]): { readonly sql: string; readonly bindings: DbValue[] } {
  const q = (name: string): string => writer.dialect.quoteIdentifier(name)
  const bindings: DbValue[] = []
  const groups = keys.map((key) => `(${columns.map((column, index) => {
    const value = key[index] ?? null
    if (value === null) return `${q(column)} is null`
    bindings.push(value)
    return `${q(column)} = ?`
  }).join(' and ')})`)
  return { sql: groups.join(' or '), bindings }
}

interface Prepared {
  readonly id: DbValue
  readonly line: number
  readonly values: Record<string, unknown>
  readonly key: readonly DbValue[]
  readonly hash: string
}

/** Busy states hold a lease; everything else is at rest. */
const BUSY: ReadonlySet<ImportBatchStatus> = new Set(['staging', 'validating', 'committing', 'rolling_back'])

export function createImports(options: ImportsOptions): Imports {
  const definitions = new Map<string, ImportDefinition>()
  const lockMs = options.lockMs ?? 10 * 60 * 1000
  const db = (): Database => options.database()
  const batches = (writer: Writer = db()) => writer.from(IMPORT_TABLES.batches)
  const staged = (writer: Writer = db()) => writer.from(IMPORT_TABLES.rows)
  const changes = (writer: Writer = db()) => writer.from(IMPORT_TABLES.changes)
  const q = (name: string): string => db().dialect.quoteIdentifier(name)

  const register = (...list: readonly ImportDefinition[]): void => {
    for (const definition of list) {
      const known = definitions.get(definition.name)
      if (known !== undefined && known !== definition) throw new FactoriaError('FCT_E082', `An import named "${definition.name}" is already registered.`)
      definitions.set(definition.name, definition)
    }
  }

  const ownedBatch = (batchId: string, owner: BatchOwner | undefined, writer: Writer = db()) => {
    const query = batches(writer).where('id', batchId)
    return owner?.user === undefined ? query : query.where('owner_id', String(owner.user))
  }

  const load = async (batchId: string, owner: BatchOwner | undefined): Promise<{ readonly batch: ImportBatch; readonly definition: ImportDefinition }> => {
    const row = await ownedBatch(batchId, owner).first()
    if (row === undefined) throw notFound(batchId)
    const batch = toBatch(row)
    const definition = definitions.get(batch.name)
    if (definition === undefined) throw new FactoriaError('FCT_E082', `Import "${batch.name}" is not registered in this process.`)
    return { batch, definition }
  }

  /**
   * ONE conditional update: `from` status (or `busy` with a lease older than lockMs) → `to`, taking the lease
   * with `token`. Returns true when this call made the transition.
   */
  const claim = async (batchId: string, owner: BatchOwner | undefined, from: readonly ImportBatchStatus[], to: ImportBatchStatus, token: string, extra?: { readonly sql: string; readonly bindings: readonly DbValue[] }): Promise<boolean> => {
    const now = Temporal.Now.instant()
    const stale = now.subtract({ milliseconds: lockMs })
    const takeover = BUSY.has(to) ? ` or (${q('status')} = ? and ${q('locked_at')} < ?)` : ''
    const fromSql = `${q('status')} in (${from.map(() => '?').join(', ')})${extra === undefined ? '' : ` and ${extra.sql}`}`
    const bindings: DbValue[] = [...from, ...(extra?.bindings ?? []), ...(BUSY.has(to) ? [to, stale] : [])]
    const changed = await ownedBatch(batchId, owner).whereRaw(`(${fromSql})${takeover}`, bindings).update({ status: to, locked_by: BUSY.has(to) ? token : null, locked_at: BUSY.has(to) ? now : null, updated_at: now })
    return changed === 1
  }

  /** ONE conditional update from a busy state this call holds: `busy` + `locked_by = token` → `to`. */
  const release = async (batchId: string, busy: ImportBatchStatus, to: ImportBatchStatus, token: string, patch: Record<string, DbValue> = {}, writer: Writer = db()): Promise<boolean> => {
    const changed = await batches(writer).where('id', batchId).where('status', busy).where('locked_by', token).update({ ...patch, status: to, locked_by: null, locked_at: null, updated_at: Temporal.Now.instant() })
    return changed === 1
  }

  /** Refreshes the lease inside a chunk transaction; a lease taken over by another worker stops this one. */
  const renew = async (trx: Transaction, batchId: string, busy: ImportBatchStatus, token: string, patch: Record<string, DbValue> = {}): Promise<void> => {
    const now = Temporal.Now.instant()
    const changed = await batches(trx).where('id', batchId).where('status', busy).where('locked_by', token).update({ ...patch, locked_at: now, updated_at: now })
    if (changed !== 1) throw LEASE_LOST
  }

  /** Why a transition was refused, from the batch as it is now. */
  const refusal = async (batchId: string, owner: BatchOwner | undefined, action: string, code: 'FCT_E127' | 'FCT_E129'): Promise<FactoriaError> => {
    const row = await ownedBatch(batchId, owner).first()
    if (row === undefined) return notFound(batchId)
    const status = String(row.status)
    const reason =
      status === 'stage_failed' ? 'its staging failed; stage the file again'
      : status === 'staging' ? 'it is still staging'
      : BUSY.has(status as ImportBatchStatus) ? `another worker is ${status.replace('_', ' ')} it`
      : `its status is ${status}`
    return new FactoriaError(code, `Import batch ${batchId} cannot ${action}: ${reason}.`, { expose: true, meta: { batchId, status } })
  }

  /** Recounts the per-status totals of a batch (one count per status, no rows in memory). */
  const recount = async (batchId: string): Promise<ImportBatch> => {
    const count = (status?: string) => (status === undefined ? staged().where('batch_id', batchId) : staged().where('batch_id', batchId).where('status', status)).count()
    const [total, valid, rejected, committed] = await Promise.all([count(), count('valid'), count('rejected'), count('committed')])
    await batches().where('id', batchId).update({ total, valid_count: valid + committed, rejected_count: rejected, committed_count: committed, updated_at: Temporal.Now.instant() })
    return toBatch(await batches().where('id', batchId).firstOrFail())
  }

  const validate = async (batchId: string, owner?: BatchOwner): Promise<ImportBatch> => {
    const { batch, definition } = await load(batchId, owner)
    if (batch.status === 'stage_failed' || batch.status === 'staging') throw await refusal(batchId, owner, 'be validated', 'FCT_E127')
    const token = randomUUID()
    if (!(await claim(batchId, owner, ['staged', 'validated'], 'validating', token))) {
      const now = await load(batchId, owner)
      if (now.batch.status === 'stage_failed' || BUSY.has(now.batch.status)) throw await refusal(batchId, owner, 'be validated', 'FCT_E127')
      // Committed, rolled back, …: nothing left to validate.
      return now.batch
    }
    const target = definition.target.definition
    const known = new Set(Object.keys(target.columns))
    try {
      for (;;) {
        const chunk = await staged().where('batch_id', batchId).where('status', 'staged').orderBy('id').limit(STAGE_CHUNK).get()
        if (chunk.length === 0) break
        const results = await Promise.all(chunk.map(async (row) => {
          const result = await definition.columns['~standard'].validate(JSON.parse(String(row.data)))
          if (result.issues !== undefined) {
            return { id: row.id as DbValue, errors: result.issues.map((issue) => ({ path: (issue.path ?? []).map((part) => String(typeof part === 'object' && part !== null ? part.key : part)).join('.'), message: issue.message })) }
          }
          const value = result.value
          if (typeof value !== 'object' || value === null || Array.isArray(value)) return { id: row.id as DbValue, errors: [{ path: '', message: 'the row schema must produce an object' }] }
          const output = value as Record<string, unknown>
          const unknown = Object.keys(output).filter((attribute) => !known.has(attribute))
          if (unknown.length > 0) return { id: row.id as DbValue, errors: unknown.map((attribute) => ({ path: attribute, message: `not an attribute of ${target.table}` })) }
          const missing = definition.key.filter((attribute) => output[attribute] === undefined || output[attribute] === null)
          if (missing.length > 0) return { id: row.id as DbValue, errors: missing.map((attribute) => ({ path: attribute, message: 'key attribute is required' })) }
          return { id: row.id as DbValue, parsed: output, hash: keyHash(definition.key.map((attribute) => output[attribute])) }
        }))
        await db().transaction(async (trx) => {
          await renew(trx, batchId, 'validating', token)
          for (const result of results) {
            if ('errors' in result) await staged(trx).where('id', result.id).update({ status: 'rejected', errors: JSON.stringify(result.errors) })
            else await staged(trx).where('id', result.id).update({ status: 'valid', parsed: JSON.stringify(result.parsed, (_key, item: unknown) => serialize(item)), key_hash: result.hash })
          }
        })
      }
      // A key repeated inside the batch: the first line wins, later ones are rejected. The derived table
      // around the grouped subquery keeps MySQL from refusing an UPDATE that reads its own table (1093).
      const alias = db().dialect.subqueryAlias?.(q('first_rows')) ?? `as ${q('first_rows')}`
      await staged()
        .where('batch_id', batchId)
        .where('status', 'valid')
        .whereRaw(`${q('id')} not in (select ${q('keep_id')} from (select min(${q('id')}) as ${q('keep_id')} from ${q(IMPORT_TABLES.rows)} where ${q('batch_id')} = ? and ${q('status')} = ? group by ${q('key_hash')}) ${alias})`, [batchId, 'valid'])
        .update({ status: 'rejected', errors: JSON.stringify([{ path: definition.key.join(','), message: 'an earlier row of this import has the same key' }]) })
    } catch (error) {
      // Back to `staged`: rows already validated keep their status, validate() again finishes the rest.
      await release(batchId, 'validating', 'staged', token).catch(() => undefined)
      if (error === LEASE_LOST) throw await refusal(batchId, owner, 'be validated', 'FCT_E127')
      throw error
    }
    if (!(await release(batchId, 'validating', 'validated', token))) throw await refusal(batchId, owner, 'finish validating', 'FCT_E127')
    return recount(batchId)
  }

  /** Writes one group of rows (the chunk, or one row) inside `trx` and records its changes and counters. */
  const writeRows = async (trx: Transaction, batchId: string, token: string, definition: ImportDefinition, rows: readonly Prepared[]): Promise<void> => {
    const target: ModelDefinition = definition.target.definition
    const keyColumns = definition.key.map((attribute) => columnOf(target, attribute))
    const pk = columnOf(target, target.primaryKey)
    const claimed = await staged(trx).whereIn('id', rows.map((row) => row.id)).where('status', 'valid').update({ status: 'committed' })
    if (claimed !== rows.length) throw CONFLICT
    const condition = keyCondition(trx, keyColumns, rows.map((row) => row.key))
    const before = new Map((await trx.from(target.table).whereRaw(condition.sql, condition.bindings).get()).map((row) => [keyHash(keyColumns.map((column) => row[column])), row]))

    const model = definition.target as unknown as {
      upsert(rows: readonly Record<string, unknown>[], options: { readonly uniqueBy: readonly string[] }, client: Transaction): Promise<number>
      create(input: Record<string, unknown>, client: Transaction): Promise<unknown>
    }
    if (definition.mode === 'insert') {
      for (const row of rows) {
        if (before.has(row.hash)) throw batchError(`Line ${row.line}: a row with this key already exists (mode 'insert').`, { line: row.line })
        await model.create(row.values, trx)
      }
    } else {
      // orm upsert needs the same attributes in every row of one statement: group rows by their attribute set.
      const groups = new Map<string, Record<string, unknown>[]>()
      for (const row of rows) {
        const values = target.softDeletes !== undefined && !(target.softDeletes in row.values) ? { ...row.values, [target.softDeletes]: null } : row.values
        const signature = Object.keys(values).toSorted().join(',')
        groups.set(signature, [...(groups.get(signature) ?? []), values])
      }
      for (const group of groups.values()) await model.upsert(group, { uniqueBy: definition.key }, trx)
    }

    const after = new Map((await trx.from(target.table).whereRaw(condition.sql, condition.bindings).get()).map((row) => [keyHash(keyColumns.map((column) => row[column])), row]))
    const now = Temporal.Now.instant()
    const entries: Record<string, DbValue>[] = []
    for (const row of rows) {
      const written = after.get(row.hash)
      // MySQL leaves a row untouched when it collided on another unique key: that row was not imported.
      if (written === undefined) throw batchError(`Line ${row.line}: the row collides with a different row's unique key.`, { line: row.line })
      const previous = before.get(row.hash)
      entries.push({
        batch_id: batchId,
        line: row.line,
        record_id: String(serialize(written[pk])),
        action: previous === undefined ? 'created' : 'updated',
        before_values: previous === undefined ? null : rowJson(previous),
        after_values: rowJson(written),
        reverted_at: null,
        created_at: now,
      })
    }
    for (let start = 0; start < entries.length; start += 200) await changes(trx).insert(entries.slice(start, start + 200))
    // Counter and lease in the same transaction: `committed_count` is exact even after a crash.
    const committed = await staged(trx).where('batch_id', batchId).where('status', 'committed').count()
    await renew(trx, batchId, 'committing', token, { committed_count: committed })
  }

  const commit = async (batchId: string, owner?: BatchOwner): Promise<ImportBatch> => {
    let { batch, definition } = await load(batchId, owner)
    if (batch.status === 'stage_failed' || batch.status === 'staging') throw await refusal(batchId, owner, 'be committed', 'FCT_E127')
    if (batch.status === 'staged') batch = await validate(batchId, owner)
    const token = randomUUID()
    if (!(await claim(batchId, owner, ['validated', 'failed'], 'committing', token))) {
      const now = await load(batchId, owner)
      if (now.batch.status === 'committed' || now.batch.status === 'rolled_back') return now.batch
      throw await refusal(batchId, owner, 'be committed', 'FCT_E127')
    }
    ;({ batch } = await load(batchId, owner))
    const target = definition.target.definition
    try {
      let committed = batch.committed
      for (;;) {
        const chunk = await staged().where('batch_id', batchId).where('status', 'valid').orderBy('id').limit(definition.chunkSize).get()
        if (chunk.length === 0) break
        await options.beforeChunk?.({ id: batchId, committed })
        const prepared: Prepared[] = chunk.map((row) => {
          const values = JSON.parse(String(row.parsed)) as Record<string, unknown>
          for (const [attribute, value] of Object.entries(values)) values[attribute] = deserialize(target.columns[attribute]?.type, value)
          const key = definition.key.map((attribute) => values[attribute] as DbValue)
          return { id: row.id as DbValue, line: Number(row.line), values, key, hash: keyHash(key) }
        })
        try {
          await db().transaction((trx) => writeRows(trx, batchId, token, definition, prepared))
        } catch (error) {
          if (error === LEASE_LOST) throw error
          if (error !== CONFLICT) {
            // Find the bad rows: one transaction per row, a failing row is rejected with its error.
            for (const row of prepared) {
              try {
                await db().transaction((trx) => writeRows(trx, batchId, token, definition, [row]))
              } catch (rowError) {
                if (rowError === LEASE_LOST) throw rowError
                if (rowError === CONFLICT) continue
                const message = rowError instanceof Error ? rowError.message : String(rowError)
                await staged().where('id', row.id).where('status', 'valid').update({ status: 'rejected', errors: JSON.stringify([{ path: '', message: message.slice(0, 1000) }]) })
              }
            }
          }
        }
        committed = toBatch(await batches().where('id', batchId).firstOrFail()).committed
        await options.onProgress?.({ id: batchId, committed })
      }
    } catch (error) {
      if (error === LEASE_LOST) throw await refusal(batchId, owner, 'go on committing', 'FCT_E127')
      const message = error instanceof Error ? error.message : String(error)
      await release(batchId, 'committing', 'failed', token, { error: message.slice(0, 2000) }).catch(() => undefined)
      throw batchError(`Import batch ${batchId} failed while committing: ${message} Run commit() again to resume.`, { batchId }, error)
    }
    if (!(await release(batchId, 'committing', 'committed', token, { error: null }))) throw await refusal(batchId, owner, 'finish committing', 'FCT_E127')
    return recount(batchId)
  }

  const stage = async (definition: ImportDefinition, source: ImportSource, owner: BatchOwner = {}): Promise<ImportBatch> => {
    register(definition)
    const id = randomUUID()
    const token = randomUUID()
    const now = Temporal.Now.instant()
    const ownerId = owner.user ?? currentActor()?.id
    await batches().insert({
      id,
      name: definition.name,
      owner_id: ownerId === undefined ? null : String(ownerId),
      status: 'staging',
      locked_by: token,
      locked_at: now,
      total: 0,
      valid_count: 0,
      rejected_count: 0,
      committed_count: 0,
      error: null,
      created_at: now,
      updated_at: now,
    })
    let lastLine = 0
    let pending: Record<string, DbValue>[] = []
    try {
      for await (const { line, row } of rowsOf(source, options.csv)) {
        lastLine = line
        pending.push({ batch_id: id, line, data: JSON.stringify(row, (_key, value: unknown) => serialize(value)), parsed: null, key_hash: null, status: 'staged', errors: null })
        if (pending.length === STAGE_CHUNK) {
          await staged().insert(pending)
          pending = []
        }
      }
      if (pending.length > 0) await staged().insert(pending)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Terminal: a partial file is never imported as if it were complete.
      await release(id, 'staging', 'stage_failed', token, { error: `Staging stopped after line ${lastLine}: ${message}`.slice(0, 2000) }).catch(() => undefined)
      throw batchError(`Import "${definition.name}" could not be staged: ${message}`, { batchId: id, line: lastLine }, error)
    }
    if (!(await release(id, 'staging', 'staged', token))) throw batchError(`Import batch ${id} changed while it was staging.`, { batchId: id })
    return recount(id)
  }

  const rollback = async (batchId: string, rollbackOptions: BatchOwner & { readonly force?: boolean } = {}): Promise<RollbackResult> => {
    const { batch, definition } = await load(batchId, rollbackOptions)
    if (batch.status === 'rolled_back') return { restored: 0, deleted: 0 }
    const token = randomUUID()
    // Only a batch at rest with committed rows; never while it is validating or committing.
    const committedRows = { sql: `${q('committed_count')} > ?`, bindings: [0] }
    if (!(await claim(batchId, rollbackOptions, ['committed', 'failed', 'rollback_failed'], 'rolling_back', token, committedRows))) {
      const now = await load(batchId, rollbackOptions)
      if (now.batch.status === 'rolled_back') return { restored: 0, deleted: 0 }
      if (!BUSY.has(now.batch.status) && now.batch.committed === 0) {
        throw new FactoriaError('FCT_E129', `Import batch ${batchId} has nothing committed to roll back (status ${now.batch.status}).`, { expose: true, meta: { batchId, status: now.batch.status } })
      }
      throw await refusal(batchId, rollbackOptions, 'be rolled back', 'FCT_E129')
    }
    const target = definition.target.definition
    const pk = columnOf(target, target.primaryKey)
    const pkType = typeOfColumn(target, pk)
    const pending = () => changes().where('batch_id', batchId).whereNull('reverted_at')

    // Pass 1: every pending change, newest first, checked against the current rows before anything is written.
    if (rollbackOptions.force !== true) {
      let changed = 0
      const examples: string[] = []
      try {
        let cursor: string | null | undefined
        do {
          const page = await pending().orderBy('id', 'desc').cursorPaginate(500, cursor)
          const current = new Map((await db().from(target.table).whereIn(pk, page.data.map((change) => deserialize(pkType, change.record_id))).get()).map((row) => [String(serialize(row[pk])), row]))
          for (const change of page.data) {
            const now = current.get(String(change.record_id))
            if (now === undefined || !sameJson(rowJson(now), String(change.after_values))) {
              changed++
              if (examples.length < 10) examples.push(String(change.record_id))
            }
          }
          cursor = page.next
        } while (cursor !== null)
      } catch (error) {
        await release(batchId, 'rolling_back', batch.status, token).catch(() => undefined)
        throw error
      }
      if (changed > 0) {
        // Nothing was written: back to the state it was in.
        await release(batchId, 'rolling_back', batch.status, token)
        throw new FactoriaError('FCT_E129', `Rollback of import batch ${batchId} refused: ${changed} row(s) changed since the import (ids ${examples.join(', ')}${changed > examples.length ? ', …' : ''}). Pass { force: true } to overwrite them.`, {
          expose: true,
          meta: { batchId, changed, ids: examples },
        })
      }
    }

    // Pass 2: revert in chunks, newest first; each chunk marks its changes reverted and renews the lease in the
    // same transaction, so an interrupted rollback (`rollback_failed`) continues where it stopped.
    let restored = 0
    let deleted = 0
    try {
      for (;;) {
        const chunk = await pending().orderBy('id', 'desc').limit(500).get()
        if (chunk.length === 0) break
        await db().transaction(async (trx) => {
          await renew(trx, batchId, 'rolling_back', token)
          const now = Temporal.Now.instant()
          for (const change of chunk) {
            const id = deserialize(pkType, change.record_id)
            if (rollbackOptions.force !== true) {
              const current = await trx.from(target.table).where(pk, id).first()
              if (current === undefined || !sameJson(rowJson(current), String(change.after_values))) {
                throw new FactoriaError('FCT_E129', `Rollback of import batch ${batchId} stopped: row ${String(change.record_id)} changed while rolling back. Review it, then run rollback() again to continue.`, { expose: true, meta: { batchId, id: String(change.record_id) } })
              }
            }
            if (change.action === 'created') {
              if (target.softDeletes !== undefined) await trx.from(target.table).where(pk, id).update({ [columnOf(target, target.softDeletes)]: now })
              else await trx.from(target.table).where(pk, id).delete()
              deleted++
            } else {
              const previous = JSON.parse(String(change.before_values)) as Record<string, unknown>
              const values: Record<string, DbValue> = {}
              for (const [column, value] of Object.entries(previous)) if (column !== pk) values[column] = deserialize(typeOfColumn(target, column), value)
              await trx.from(target.table).where(pk, id).update(values)
              restored++
            }
            await changes(trx).where('id', change.id as DbValue).update({ reverted_at: now })
          }
        })
      }
    } catch (error) {
      if (error === LEASE_LOST) throw await refusal(batchId, rollbackOptions, 'go on rolling back', 'FCT_E129')
      const message = error instanceof Error ? error.message : String(error)
      await release(batchId, 'rolling_back', 'rollback_failed', token, { error: message.slice(0, 2000) }).catch(() => undefined)
      throw error
    }
    await staged().where('batch_id', batchId).where('status', 'committed').update({ status: 'valid' })
    if (!(await release(batchId, 'rolling_back', 'rolled_back', token, { committed_count: 0, error: null }))) throw await refusal(batchId, rollbackOptions, 'finish rolling back', 'FCT_E129')
    return { restored, deleted }
  }

  return {
    register,
    stage,
    validate,
    commit,
    async run(definition, source, owner) {
      const batch = await stage(definition, source, owner)
      await validate(batch.id, owner)
      return commit(batch.id, owner)
    },
    async find(batchId, owner) {
      const row = await ownedBatch(batchId, owner).first()
      return row === undefined ? undefined : toBatch(row)
    },
    rejectedRows(batchId, owner) {
      return {
        async *[Symbol.asyncIterator]() {
          // The owner check runs before the first row, so another owner's batch reads as not found.
          if ((await ownedBatch(batchId, owner).first()) === undefined) throw notFound(batchId)
          for await (const row of staged().where('batch_id', batchId).where('status', 'rejected').orderBy('id').stream()) {
            yield { line: Number(row.line), data: JSON.parse(String(row.data)) as Record<string, unknown>, errors: JSON.parse(String(row.errors ?? '[]')) as RejectedRow['errors'] }
          }
        },
      }
    },
    rollback,
    async pruneBatches({ olderThan }) {
      // Abandoned staging (its process died) becomes stage_failed first: one conditional update.
      await batches().where('status', 'staging').where('updated_at', '<', olderThan).update({ status: 'stage_failed', locked_by: null, locked_at: null, error: 'Staging was abandoned.' })
      const finished = await batches().whereIn('status', ['committed', 'rolled_back', 'stage_failed']).where('updated_at', '<', olderThan).select('id').get()
      let rows = 0
      for (let start = 0; start < finished.length; start += 500) {
        const ids = finished.slice(start, start + 500).map((row) => row.id as DbValue)
        rows += await staged().whereIn('batch_id', ids).delete()
      }
      return { batches: finished.length, rows }
    },
  }
}
