import { FactoriaError } from '@factoria-js/core'
import { identifier } from './client-sql.ts'
import type { Database, DbValue, QueryBuilder, Row } from './contracts.ts'

const invalid = (message: string) => new FactoriaError('FCT_E141', message, { expose: true })

/** Options for `copyRange()`. */
export interface CopyRangeOptions {
  /** Source database connection. */
  readonly source: Database
  /** Target database connection. */
  readonly target: Database
  /** Source table name. */
  readonly table: string
  /** Target table name. Default: `table`. */
  readonly targetTable?: string
  /** Unique key the range is taken on and rows are upserted by (unless `uniqueBy` overrides it). */
  readonly key: string
  /** Inclusive lower bound of `key`. */
  readonly from: DbValue
  /** Inclusive upper bound of `key`. */
  readonly to: DbValue
  /**
   * Columns to copy: either a list of shared column names, or a `{ [targetColumn]: sourceColumn }` mapping.
   * Default: every column of the first source row in the range.
   */
  readonly columns?: readonly string[] | Readonly<Record<string, string>>
  /** Optional row transformer applied after `columns` mapping and before `defaults`. */
  readonly mapRow?: (row: Row) => Row
  /** Default values for target columns not already present on the mapped row. */
  readonly defaults?: Readonly<Record<string, DbValue>>
  /** Bound equality filter (`{ column: value }`, `null` becomes `is null`) applied to the source. */
  readonly where?: Readonly<Record<string, DbValue>>
  /** Composite key columns on the target for the upsert. Default: `[key]`. */
  readonly uniqueBy?: readonly string[]
  /** Rows per keyset batch. Default 1000. */
  readonly batchSize?: number
  /** Count and compare only; writes nothing. Default true. */
  readonly dryRun?: boolean
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal
}

/** Row count and the min and max of the key over a range. */
export interface RangeStats {
  /** Number of rows in the range. */
  readonly count: number
  /** Smallest key value in the range, or `null` when empty. */
  readonly min: DbValue | null
  /** Largest key value in the range, or `null` when empty. */
  readonly max: DbValue | null
}

/** Result of `copyRange()`. */
export interface CopyRangeResult {
  /** Rows in the range on the source before the copy. */
  readonly planned: number
  /** Rows written to the target. 0 when `dryRun` is set. */
  readonly copied: number
  /** Source range statistics after the run. */
  readonly source: RangeStats
  /** Target range statistics after the run. */
  readonly target: RangeStats
  /** True when count, min and max of the range are equal on both sides after the copy. */
  readonly matched: boolean
}

/** Options for `compareRanges()`. */
export interface CompareRangesOptions {
  /** Source database connection. */
  readonly source: Database
  /** Target database connection. */
  readonly target: Database
  /** Source table name. */
  readonly sourceTable: string
  /** Target table name. Default: `sourceTable`. */
  readonly targetTable?: string
  /** Key column compared on both tables. */
  readonly key: string
  /** Inclusive lower bound of `key`. */
  readonly from: DbValue
  /** Inclusive upper bound of `key`. */
  readonly to: DbValue
  /** Bound equality filter applied to the source table. */
  readonly where?: Readonly<Record<string, DbValue>>
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal
}

/** Result of `compareRanges()`. */
export interface CompareRangesResult {
  /** Source range statistics. */
  readonly source: RangeStats
  /** Target range statistics. */
  readonly target: RangeStats
  /** True when count, min and max agree on both sides. */
  readonly matched: boolean
}

/** Options for `missingKeys()`. */
export interface MissingKeysOptions {
  /** Source database connection. */
  readonly source: Database
  /** Target database connection. */
  readonly target: Database
  /** Source table name. */
  readonly sourceTable: string
  /** Target table name. Default: `sourceTable`. */
  readonly targetTable?: string
  /** Source column to inspect for distinct values. */
  readonly column: string
  /** Target column to check against. Default: `column`. */
  readonly targetColumn?: string
  /** Bound equality filter applied to the source table. */
  readonly where?: Readonly<Record<string, DbValue>>
  /** Maximum number of missing keys to return. */
  readonly limit?: number
  /** Batch size for reading source keys and checking target `IN` lookups. Default 500. */
  readonly batchSize?: number
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal
}

/** Options for `deleteCopied()`. */
export interface DeleteCopiedOptions {
  /** Source database connection. */
  readonly source: Database
  /** Target database connection. */
  readonly target: Database
  /** Source table name. */
  readonly table: string
  /** Target table name. Default: `table`. */
  readonly targetTable?: string
  /** Key column on both tables. */
  readonly key: string
  /** Inclusive lower bound of `key`. */
  readonly from: DbValue
  /** Inclusive upper bound of `key`. */
  readonly to: DbValue
  /** Bound equality filter applied to the source table. */
  readonly where?: Readonly<Record<string, DbValue>>
  /** Rows per keyset batch. Default 1000. */
  readonly batchSize?: number
  /** Check only without deleting from source. Default true. */
  readonly dryRun?: boolean
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal
}

/** Result of `deleteCopied()`. */
export interface DeleteCopiedResult {
  /** Number of source rows checked in the range. */
  readonly checked: number
  /** Number of source rows actually deleted (0 when `dryRun` is true). */
  readonly deleted: number
  /** Number of checked source rows still remaining (`checked - deleted`). */
  readonly kept: number
}

const IN_CHUNK_SIZE = 500

function applyWhere<R extends Row>(query: QueryBuilder<R>, where: Readonly<Record<string, DbValue>> | undefined): QueryBuilder<R> {
  if (where === undefined) return query
  let next = query
  for (const [column, value] of Object.entries(where)) {
    next = value === null ? next.whereNull(column) : next.where(column, value)
  }
  return next
}

function validateWhere(where: Readonly<Record<string, DbValue>> | undefined, db: Database): void {
  if (where === undefined) return
  for (const column of Object.keys(where)) identifier(column, db.dialect)
}

async function rangeStats(
  db: Database,
  table: string,
  key: string,
  from: DbValue,
  to: DbValue,
  where?: Readonly<Record<string, DbValue>>,
  signal?: AbortSignal,
): Promise<RangeStats> {
  const scope = () => applyWhere(db.from(table), where).where(key, '>=', from).where(key, '<=', to)
  const count = await scope().count({ signal })
  const min = await scope().min(key, { signal })
  const max = await scope().max(key, { signal })
  return { count, min, max }
}

/** Equal when both are null, or when their text forms match (keys may come back as number on one engine and bigint on another). */
function sameValue(a: DbValue | null, b: DbValue | null): boolean {
  if (a === null || b === null) return a === b
  return String(a) === String(b)
}

/** Canonical map/set key so `1` (number) and `1n` (bigint) match across engines without colliding with `'1'` (string). */
function normKey(value: DbValue): string {
  if (value instanceof Uint8Array) return `b:${Buffer.from(value).toString('hex')}`
  if (typeof value === 'number' || typeof value === 'bigint') return `n:${String(value)}`
  if (typeof value === 'string') return `s:${value}`
  return `o:${String(value)}`
}

async function findPresentKeys(
  target: Database,
  targetTable: string,
  targetColumn: string,
  keys: readonly DbValue[],
  signal?: AbortSignal,
): Promise<Set<string>> {
  const present = new Set<string>()
  for (let start = 0; start < keys.length; start += IN_CHUNK_SIZE) {
    const chunk = keys.slice(start, start + IN_CHUNK_SIZE)
    const rows = await target.from(targetTable).select(targetColumn).whereIn(targetColumn, chunk).get({ signal })
    for (const row of rows) {
      const value = row[targetColumn]
      if (value !== undefined && value !== null) present.add(normKey(value))
    }
  }
  return present
}

/**
 * Copies the rows with `from <= key <= to` from `source` to `target` in key order, in keyset batches, upserting
 * on `uniqueBy` (default `[key]`). Re-running it is safe. Both sides are counted for the range afterwards, and
 * `matched` says whether count, min and max agree. `dryRun` (the default) only counts and compares; set
 * `dryRun: false` to write.
 */
export async function copyRange(options: CopyRangeOptions): Promise<CopyRangeResult> {
  const { source, target, table, key, from, to, signal } = options
  const targetTable = options.targetTable ?? table
  const batchSize = options.batchSize ?? 1000
  const dryRun = options.dryRun ?? true
  const uniqueBy = options.uniqueBy ?? [key]

  identifier(table, source.dialect)
  identifier(targetTable, target.dialect)
  identifier(key, source.dialect)
  validateWhere(options.where, source)
  for (const column of Object.keys(options.defaults ?? {})) identifier(column, target.dialect)
  if (uniqueBy.length === 0) throw invalid('uniqueBy must not be empty.')
  for (const column of uniqueBy) identifier(column, target.dialect)

  const columnMap = options.columns !== undefined && !Array.isArray(options.columns) ? options.columns : undefined
  if (Array.isArray(options.columns)) {
    for (const column of options.columns) identifier(column, source.dialect)
  } else if (columnMap !== undefined) {
    const entries = Object.entries(columnMap)
    if (entries.length === 0) throw invalid('columns mapping must not be empty.')
    for (const [targetCol, sourceCol] of entries) {
      identifier(targetCol, target.dialect)
      identifier(sourceCol, source.dialect)
    }
  }

  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) throw invalid('batchSize must be an integer from 1 to 10000.')
  if (from === null || from === undefined || to === null || to === undefined) throw invalid('from and to are required.')

  const planned = (await rangeStats(source, table, key, from, to, options.where, signal)).count

  if (!dryRun && planned > 0) {
    let selected: string[]
    if (Array.isArray(options.columns)) {
      selected = [...new Set([key, ...options.columns])]
    } else if (columnMap !== undefined) {
      selected = [...new Set([key, ...Object.values(columnMap)])]
    } else {
      const first = await applyWhere(source.from(table), options.where).where(key, '>=', from).where(key, '<=', to).orderBy(key).first({ signal })
      selected = Object.keys(first ?? {})
    }

    let after: DbValue | undefined
    for (;;) {
      const base = applyWhere(source.from(table), options.where).select(...selected)
      const lower = after === undefined ? base.where(key, '>=', from) : base.where(key, '>', after)
      const rows = await lower.where(key, '<=', to).orderBy(key).limit(batchSize).get({ signal })
      if (rows.length === 0) break

      const mappedRows = rows.map((row) => {
        let mapped: Row
        if (columnMap !== undefined) {
          const out: Record<string, DbValue> = Object.create(null)
          for (const [targetCol, sourceCol] of Object.entries(columnMap)) {
            out[targetCol] = row[sourceCol] as DbValue
          }
          mapped = out
        } else {
          mapped = row
        }
        if (options.mapRow !== undefined) mapped = options.mapRow(mapped)
        if (options.defaults !== undefined) mapped = { ...options.defaults, ...mapped }
        return mapped
      })

      await target.from(targetTable).upsert(mappedRows, { uniqueBy }, { signal })
      if (rows.length < batchSize) break
      const last = rows.at(-1)?.[key]
      if (last === undefined) throw invalid(`The copy needs the "${key}" column in the selected rows.`)
      after = last
    }
  }

  const mappedKey =
    columnMap === undefined
      ? key
      : (Object.entries(columnMap).find(([, sourceCol]) => sourceCol === key)?.[0] ??
        (Object.hasOwn(columnMap, key) || (options.defaults !== undefined && Object.hasOwn(options.defaults, key)) ? key : undefined))

  const copied = dryRun ? 0 : planned
  const sourceAfter = await rangeStats(source, table, key, from, to, options.where, signal)
  const targetAfter =
    mappedKey !== undefined
      ? await rangeStats(target, targetTable, mappedKey, from, to, undefined, signal)
      : { count: await target.from(targetTable).count({ signal }), min: null, max: null }
  const matched = sourceAfter.count === targetAfter.count && sameValue(sourceAfter.min, targetAfter.min) && sameValue(sourceAfter.max, targetAfter.max)
  return { planned, copied, source: sourceAfter, target: targetAfter, matched }
}

/**
 * Compares row count, min key, and max key for `[from, to]` between `source` and `target` without writing anything.
 */
export async function compareRanges(options: CompareRangesOptions): Promise<CompareRangesResult> {
  const { source, target, sourceTable, key, from, to, signal } = options
  const targetTable = options.targetTable ?? sourceTable
  identifier(sourceTable, source.dialect)
  identifier(targetTable, target.dialect)
  identifier(key, source.dialect)
  validateWhere(options.where, source)
  if (from === null || from === undefined || to === null || to === undefined) throw invalid('from and to are required.')

  const sourceStats = await rangeStats(source, sourceTable, key, from, to, options.where, signal)
  const targetStats = await rangeStats(target, targetTable, key, from, to, undefined, signal)
  const matched = sourceStats.count === targetStats.count && sameValue(sourceStats.min, targetStats.min) && sameValue(sourceStats.max, targetStats.max)
  return { source: sourceStats, target: targetStats, matched }
}

/**
 * Returns distinct non-null values of `column` in `sourceTable` (matching optional `where`) that are absent from
 * `targetTable`.`targetColumn`, using keyset batching and bound `IN` lookups.
 */
export async function missingKeys(options: MissingKeysOptions): Promise<readonly DbValue[]> {
  const { source, target, sourceTable, column, signal } = options
  const targetTable = options.targetTable ?? sourceTable
  const targetColumn = options.targetColumn ?? column
  const batchSize = options.batchSize ?? IN_CHUNK_SIZE
  const limit = options.limit

  identifier(sourceTable, source.dialect)
  identifier(targetTable, target.dialect)
  identifier(column, source.dialect)
  identifier(targetColumn, target.dialect)
  validateWhere(options.where, source)
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) throw invalid('batchSize must be an integer from 1 to 10000.')
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw invalid('limit must be an integer ≥ 1.')

  const missing: DbValue[] = []
  let after: DbValue | undefined
  for (;;) {
    let query = applyWhere(source.from(sourceTable), options.where).select(column).whereNotNull(column)
    if (after !== undefined) query = query.where(column, '>', after)
    const rows = await query.groupBy(column).orderBy(column).limit(batchSize).get({ signal })
    if (rows.length === 0) break

    const keys = rows.map((row) => row[column] as DbValue)
    const present = await findPresentKeys(target, targetTable, targetColumn, keys, signal)
    for (const value of keys) {
      if (!present.has(normKey(value))) {
        missing.push(value)
        if (limit !== undefined && missing.length >= limit) return missing
      }
    }
    if (rows.length < batchSize) break
    after = keys.at(-1)!
  }
  return missing
}

/**
 * Deletes rows in `[from, to]` from `source` only when their `key` is confirmed present in `target`, batch by batch.
 * `dryRun` defaults to `true`, which checks counts without deleting (`deleted` is 0 and `kept` equals `checked`).
 */
export async function deleteCopied(options: DeleteCopiedOptions): Promise<DeleteCopiedResult> {
  const { source, target, table, key, from, to, signal } = options
  const targetTable = options.targetTable ?? table
  const batchSize = options.batchSize ?? 1000
  const dryRun = options.dryRun ?? true

  identifier(table, source.dialect)
  identifier(targetTable, target.dialect)
  identifier(key, source.dialect)
  validateWhere(options.where, source)
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10_000) throw invalid('batchSize must be an integer from 1 to 10000.')
  if (from === null || from === undefined || to === null || to === undefined) throw invalid('from and to are required.')

  let checked = 0
  let deleted = 0
  let after: DbValue | undefined

  for (;;) {
    const base = applyWhere(source.from(table), options.where).select(key)
    const lower = after === undefined ? base.where(key, '>=', from) : base.where(key, '>', after)
    const rows = await lower.where(key, '<=', to).orderBy(key).limit(batchSize).get({ signal })
    if (rows.length === 0) break

    const keys = rows.map((row) => row[key] as DbValue)
    checked += keys.length

    if (!dryRun) {
      const present = await findPresentKeys(target, targetTable, key, keys, signal)
      const confirmed = keys.filter((value) => present.has(normKey(value)))
      for (let start = 0; start < confirmed.length; start += IN_CHUNK_SIZE) {
        const chunk = confirmed.slice(start, start + IN_CHUNK_SIZE)
        deleted += await applyWhere(source.from(table), options.where).whereIn(key, chunk).delete({ signal })
      }
    }

    if (rows.length < batchSize) break
    const last = keys.at(-1)
    if (last === undefined) throw invalid(`The delete needs the "${key}" column in the selected rows.`)
    after = last
  }

  return { checked, deleted, kept: checked - deleted }
}
