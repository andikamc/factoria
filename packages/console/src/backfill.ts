/**
 * Repair-command kit (1.2.0): `defineBackfill()` turns a data repair into a safe `fct` command.
 *
 * - DRY-RUN by default: it counts the affected rows and walks the chunks without writing. Only `--apply` writes.
 * - Keyset chunks: `scope` returns the keys of the next chunk AFTER a cursor (`where id > ? order by id limit ?`),
 *   so all ids are never in memory and every chunk resumes from the last key: `--after <cursor>`.
 * - Each `apply` chunk runs in a transaction when the app has a database (`'db'` binding).
 * - On failure it prints the last cursor that completed and exits 1; rerun with `--after <that cursor>`.
 */
import { FactoriaError } from '@factoria-js/core'
import type { AppContext } from '@factoria-js/core'
import { defineCommand } from './command.ts'
import type { Command, CommandContext, FlagDefinition, FlagsShape, InferFlags } from './contracts.ts'

/** A chunk key: the ordered key column of the last row (`id`), as text or a number. */
export type BackfillCursor = string | number

/** The standard scope flags, parsed. */
export interface BackfillScope {
  /** `--from`: inclusive lower bound of the key (or of a date column, your choice), as typed. */
  readonly from: string | undefined
  /** `--to`: inclusive upper bound, as typed. */
  readonly to: string | undefined
  /** `--limit`: stop after this many rows. */
  readonly limit: number | undefined
  /** `--id`: only these keys (repeatable). */
  readonly ids: readonly string[]
  /** `--after`: resume after this cursor (exclusive). */
  readonly after: BackfillCursor | undefined
}

/** A database-like handle: the app's `'db'` binding, or a transaction of it during `apply` with `--apply`. */
export interface BackfillDatabase {
  rawQuery<R extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(sql: string, bindings?: readonly unknown[]): Promise<{ readonly rows: readonly R[]; readonly rowCount: number }>
}

export interface BackfillContext<F extends FlagsShape = FlagsShape> {
  readonly scope: BackfillScope
  /** The custom flags the definition declares. */
  readonly flags: InferFlags<F>
  /** The booted app, for services (`app.container.make(...)`). */
  readonly app: AppContext
  /** The database, or `undefined` when the app has none. In `apply` with `--apply`, the chunk's transaction. */
  readonly db: BackfillDatabase | undefined
  /** True with `--apply`: `apply` may write. False in a dry run. */
  readonly writing: boolean
}

export interface BackfillDefinition<F extends FlagsShape = FlagsShape> {
  /** Command name, e.g. `backfill:order-totals`. */
  readonly name: string
  readonly description: string
  /** Custom flags beyond the standard ones (`--from`, `--to`, `--limit`, `--id`, `--after`, `--apply`, `--chunk-size`, `--keep-going`). */
  readonly flags?: F
  /** Rows per chunk. Default 500. `--chunk-size` overrides it. */
  readonly chunkSize?: number
  /** How many rows the scope affects (one set-based `count(*)`), printed before anything runs. */
  count(context: BackfillContext<F>): Promise<number>
  /**
   * The keys of the next chunk, in key order, strictly after `after` (undefined: from the start), at most `size`.
   * An empty list ends the run. Select only the key column: never load whole rows or all ids at once.
   */
  scope(context: BackfillContext<F>, after: BackfillCursor | undefined, size: number): Promise<readonly BackfillCursor[]>
  /**
   * Repairs one chunk with a set-based write (`update … where id in (…)` or `where id > ? and id <= ?`), and returns
   * how many rows it changed (a number, or `{ changed }`; returning nothing counts every key). Runs only with
   * `--apply`, in a transaction when there is a database. With `--keep-going`, a throw skips this chunk (rolled back)
   * and the run continues; the failed chunks are listed at the end.
   */
  apply(context: BackfillContext<F>, keys: readonly BackfillCursor[]): Promise<number | void | { readonly changed: number }>
}

/** A chunk that `--keep-going` skipped: its key range and the error that rolled it back. */
interface BackfillFailedChunk {
  readonly first: BackfillCursor
  readonly last: BackfillCursor
  readonly size: number
  readonly error: string
}

const STANDARD_FLAGS = {
  apply: { type: 'boolean', description: 'Write the changes (without it, a dry run: count and walk the chunks only)' },
  from: { type: 'string', description: 'Lower bound of the scope (inclusive)' },
  to: { type: 'string', description: 'Upper bound of the scope (inclusive)' },
  limit: { type: 'number', description: 'Stop after this many rows' },
  id: { type: 'string', multiple: true, description: 'Only this key (repeatable)' },
  after: { type: 'string', description: 'Resume after this cursor (printed by a failed or stopped run)' },
  'chunk-size': { type: 'number', description: 'Rows per chunk' },
  'keep-going': { type: 'boolean', description: 'Continue after a chunk fails; the failed chunks are listed at the end' },
} as const satisfies Readonly<Record<string, FlagDefinition>>

const RESERVED = new Set([...Object.keys(STANDARD_FLAGS), 'json', 'help', 'no-color', 'force', 'no-interaction'])

/** A numeric-looking `--after` resumes numeric keys; anything else stays text. */
function parseCursor(raw: unknown): BackfillCursor | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  return /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : raw
}

function positiveInteger(value: unknown, flag: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new FactoriaError('FCT_E061', `--${flag} must be a positive whole number.`)
  return value
}

interface TransactionCapable extends BackfillDatabase {
  transaction<T>(work: (trx: BackfillDatabase) => Promise<T>): Promise<T>
  readonly dialect?: { readonly name: string }
}

/** Thrown inside the dry-run transaction to roll it back; never escapes `dryRunTransaction`. */
const ROLLBACK = Symbol('factoria.backfill.rollback')

/**
 * Runs `work` in a transaction that is ALWAYS rolled back, so a dry run cannot keep any write, even one `count` or
 * `scope` makes by mistake (an `UPDATE … RETURNING`, a `DELETE`). On PostgreSQL it is also read-only, so such a
 * write fails at once instead of only being undone. (MySQL only accepts READ ONLY when the transaction starts, which
 * the database API does not expose, so there the rollback alone undoes the write.)
 */
async function dryRunTransaction<T>(db: TransactionCapable, work: (trx: BackfillDatabase) => Promise<T>): Promise<T> {
  let result: { value: T } | undefined
  try {
    await db.transaction(async (trx) => {
      if (db.dialect?.name === 'postgres') await trx.rawQuery('set transaction read only')
      result = { value: await work(trx) }
      throw ROLLBACK
    })
  } catch (error) {
    if (error !== ROLLBACK) throw error
  }
  return result!.value
}

/** How many rows a chunk changed: the number `apply` returns, the `changed` of an object, or every key when it returns nothing. */
function changedOf(result: number | void | { readonly changed: number }, keys: number): number {
  if (typeof result === 'number') return result
  if (typeof result === 'object') return result.changed
  return keys
}

function databaseOf(app: AppContext): TransactionCapable | undefined {
  // `'db' as never`: the console does not depend on @factoria-js/database, so its container augmentation may be absent.
  return app.container.has('db' as never) ? (app.container.make('db' as never) as TransactionCapable) : undefined
}

/**
 * Defines a data-repair command. Register it like any command (`extend.command(...)` in a plugin or provider).
 *
 * ```ts
 * export default defineBackfill({
 *   name: 'backfill:order-totals',
 *   description: 'Recompute orders.total from order_lines',
 *   count: ({ db }) => db!.rawQuery('select count(*) as n from orders where total is null').then((r) => Number(r.rows[0]?.n)),
 *   scope: ({ db }, after, size) => db!.rawQuery('select id from orders where total is null and id > ? order by id limit ?', [after ?? 0, size]).then((r) => r.rows.map((row) => Number(row.id))),
 *   apply: ({ db }, ids) => db!.rawQuery(`update orders set total = (…) where id in (${ids.map(() => '?').join(', ')})`, ids).then((r) => r.rowCount),
 * })
 * ```
 */
export function defineBackfill<const F extends FlagsShape = Record<never, never>>(definition: BackfillDefinition<F>): Command {
  for (const flag of Object.keys(definition.flags ?? {})) {
    if (RESERVED.has(flag)) throw new FactoriaError('FCT_E061', `defineBackfill("${definition.name}"): the flag --${flag} is reserved by the backfill kit.`)
  }
  const defaultChunk = definition.chunkSize ?? 500
  if (!Number.isInteger(defaultChunk) || defaultChunk < 1) throw new FactoriaError('FCT_E061', `defineBackfill("${definition.name}"): chunkSize must be a positive whole number.`)

  return defineCommand(definition.name, {
    description: definition.description,
    flags: { ...STANDARD_FLAGS, ...definition.flags } as FlagsShape,
    async run(context: CommandContext) {
      const flags = context.flags as Readonly<Record<string, unknown>>
      const writing = flags.apply === true
      const keepGoing = flags['keep-going'] === true
      const size = positiveInteger(flags['chunk-size'], 'chunk-size') ?? defaultChunk
      const limit = positiveInteger(flags.limit, 'limit')
      const scope: BackfillScope = {
        from: typeof flags.from === 'string' ? flags.from : undefined,
        to: typeof flags.to === 'string' ? flags.to : undefined,
        limit,
        ids: Array.isArray(flags.id) ? (flags.id as string[]) : [],
        after: parseCursor(flags.after),
      }
      const app = await context.app()
      const db = databaseOf(app)
      const custom = Object.fromEntries(Object.keys(definition.flags ?? {}).map((key) => [key, flags[key]])) as InferFlags<F>
      const base: BackfillContext<F> = { scope, flags: custom, app, db, writing }
      const { output } = context
      /** `count` and `scope` in a dry run: inside a transaction that is always rolled back, so nothing they write stays. */
      const readOnly = <T>(work: (context: BackfillContext<F>) => Promise<T>): Promise<T> =>
        writing || db === undefined ? work(base) : dryRunTransaction(db, (trx) => work({ ...base, db: trx }))

      const total = await readOnly((current) => definition.count(current))
      const planned = limit === undefined ? total : Math.min(total, limit)
      output.line(`${definition.name}: ${total} row(s) in scope${limit === undefined ? '' : `, limited to ${planned}`}${scope.after === undefined ? '' : `, resuming after ${String(scope.after)}`}.`)
      if (!writing) output.line('Dry run: nothing is written. Pass --apply to write.')

      let cursor = scope.after
      let processed = 0
      let changed = 0
      let chunks = 0
      const failed: BackfillFailedChunk[] = []
      try {
        for (;;) {
          const remaining = limit === undefined ? Infinity : limit - processed
          if (remaining <= 0) break
          const want = Math.min(size, remaining)
          const after = cursor
          const keys = await readOnly((current) => definition.scope(current, after, want))
          if (keys.length === 0) break
          if (keys.length > want) throw new FactoriaError('FCT_E061', `${definition.name}: scope returned ${keys.length} keys for a chunk of ${want}.`)
          if (writing) {
            const run = (handle: BackfillDatabase | undefined) => definition.apply({ ...base, db: handle }, keys)
            try {
              const result = db === undefined ? await run(undefined) : await db.transaction((trx) => run(trx))
              changed += changedOf(result, keys.length)
            } catch (error) {
              if (!keepGoing) throw error
              // Only an apply failure is skipped: the chunk is recorded, the cursor moves past it, and no row is counted.
              const message = error instanceof Error ? error.message : String(error)
              failed.push({ first: keys[0]!, last: keys.at(-1)!, size: keys.length, error: message })
              output.error(`${definition.name}: chunk ${String(keys[0])}..${String(keys.at(-1))} (${keys.length} row(s)) failed and was skipped: ${message}`)
              cursor = keys.at(-1)
              continue
            }
          }
          // Only a chunk that fully committed moves the cursor, so a rerun with --after never skips rows.
          cursor = keys.at(-1)
          processed += keys.length
          chunks++
          output.line(`  chunk ${chunks}: ${keys.length} row(s), ${processed}/${planned}, cursor ${String(cursor)}`)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        output.error(`${definition.name} failed after ${processed} row(s): ${message}`)
        output.error(cursor === undefined ? 'No chunk completed. Rerun the same command.' : `Last completed cursor: ${String(cursor)}. Resume with --after ${String(cursor)}`)
        output.result({ ok: false, dryRun: !writing, total, processed, changed, chunks, cursor: cursor ?? null, error: message })
        return 1
      }
      if (failed.length > 0) {
        output.result({ ok: false, dryRun: false, total, processed, changed, chunks, cursor: cursor ?? null, failed })
        output.error(`${definition.name}: ${failed.length} chunk(s) failed, ${processed} row(s) committed. Rerun each failed range with --from/--to or --id.`)
        return 1
      }
      output.result({ ok: true, dryRun: !writing, total, processed, changed, chunks, cursor: cursor ?? null })
      if (writing) output.success(`${definition.name}: ${changed} row(s) changed in ${chunks} chunk(s).`)
      else output.success(`${definition.name} (dry run): ${processed} row(s) in ${chunks} chunk(s) would be processed.`)
      return 0
    },
  })
}
