import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { Actor } from '@factoria-js/core'
import type { Database, DbValue, QueryResult, Queryable, Row, Transaction } from '@factoria-js/database/contracts'
import type { DispatchResult, FailedJob, FlowEffects, HistoryQuery, HistoryStatus, JobHistoryEntry, PushInput, QueueDriver, QueueStats, QueueTransaction, RateLimit, ReservedJob, StoredCallback } from './contracts.ts'

export interface DatabaseDriverOptions {
  /** Resolves the database lazily, so the driver can be configured before the database plugin boots. */
  readonly database: () => Database
  /** Jobs table. Default `factoria_jobs`. */
  readonly table?: string
  /** Failed jobs table. Default `factoria_failed_jobs`. */
  readonly failedTable?: string
  /**
   * A reserved job whose worker never finished it becomes available again after this many ms
   * (crash safety). Must exceed the longest job. Default 300 000.
   */
  readonly visibilityMs?: number
  /** Create the tables on first use (`CREATE TABLE IF NOT EXISTS`). Default true. */
  readonly autoCreate?: boolean
  /**
   * Opt in to priority, unique and debounce keys, job history, and trace propagation. Needs
   * `queueFeaturesMigration()` (or `autoCreate`) for the extra columns and the history table. Default false:
   * the SQL and behaviour are then exactly those of earlier releases.
   */
  readonly features?: boolean
  /** With `features`: record completed jobs (and cancelled ones) in the history table. Default false. */
  readonly keepCompleted?: boolean
  /** With `features`: record failed jobs, with their payload, in the history table. Default false. */
  readonly keepFailed?: boolean
  /** With `features`: the default age in ms that `queue.prune()` and `queue:prune` delete history rows after. */
  readonly pruneMs?: number
  /**
   * Receives a warning when a stored job carries an actor that is not valid (the job then runs
   * without one). Default: `process.emitWarning`. The `queue()` plugin passes the app logger.
   */
  readonly logger?: { warn(fields: Record<string, unknown>, message: string): void }
}

/** Bounds on a stored actor: a row edited by hand, or written by a buggy dispatcher, must not run as anyone. */
const ACTOR_ID_MAX = 255
const ACTOR_TEXT_MAX = 255

/**
 * The actor of a stored job, validated: `id` a non-empty string (≤ 255 characters) or a finite
 * number, `type` and `name` optional strings (≤ 255 characters). Extra fields are dropped. Returns
 * the reason instead when the value is not a valid actor.
 */
function validActor(value: unknown): { readonly actor: Actor } | { readonly reason: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { reason: 'the actor is not an object' }
  const { id, type, name } = value as Record<string, unknown>
  if (typeof id === 'number') {
    if (!Number.isFinite(id)) return { reason: 'the actor id is not a finite number' }
  } else if (typeof id !== 'string' || id === '' || id.length > ACTOR_ID_MAX) {
    return { reason: `the actor id must be a number or a string of 1 to ${ACTOR_ID_MAX} characters` }
  }
  for (const [field, text] of [['type', type], ['name', name]] as const) {
    if (text !== undefined && (typeof text !== 'string' || text.length > ACTOR_TEXT_MAX)) return { reason: `the actor ${field} must be a string of at most ${ACTOR_TEXT_MAX} characters` }
  }
  return { actor: { id, ...(type === undefined ? {} : { type: type as string }), ...(name === undefined ? {} : { name: name as string }) } }
}

/** DDL for the two queue tables on the database's dialect. */
export function queueTablesSql(db: Pick<Database, 'dialect'>, jobs = 'factoria_jobs', failed = 'factoria_failed_jobs'): readonly string[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const t = {
    id: q('id'), queue: q('queue'), name: q('name'), payload: q('payload'), attempts: q('attempts'),
    availableAt: q('available_at'), reservedAt: q('reserved_at'), reservedBy: q('reserved_by'), createdAt: q('created_at'),
    exception: q('exception'), failedAt: q('failed_at'),
  }
  switch (db.dialect.name) {
    case 'postgres':
      return [
        `create table if not exists ${q(jobs)} (${t.id} bigserial primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} text not null, ${t.attempts} integer not null default 0, ${t.availableAt} bigint not null, ${t.reservedAt} bigint null, ${t.reservedBy} varchar(191) null, ${t.createdAt} bigint not null)`,
        `create index if not exists ${q(`${jobs}_queue_available`)} on ${q(jobs)} (${t.queue}, ${t.availableAt})`,
        `create table if not exists ${q(failed)} (${t.id} bigserial primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} text not null, ${t.exception} text not null, ${t.failedAt} bigint not null)`,
      ]
    case 'mysql':
      return [
        `create table if not exists ${q(jobs)} (${t.id} bigint auto_increment primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} longtext not null, ${t.attempts} int not null default 0, ${t.availableAt} bigint not null, ${t.reservedAt} bigint null, ${t.reservedBy} varchar(191) null, ${t.createdAt} bigint not null, key ${q(`${jobs}_queue_available`)} (${t.queue}, ${t.availableAt}))`,
        `create table if not exists ${q(failed)} (${t.id} bigint auto_increment primary key, ${t.queue} varchar(191) not null, ${t.name} varchar(191) not null, ${t.payload} longtext not null, ${t.exception} longtext not null, ${t.failedAt} bigint not null)`,
      ]
    default:
      return [
        `create table if not exists ${q(jobs)} (${t.id} integer primary key autoincrement, ${t.queue} text not null, ${t.name} text not null, ${t.payload} text not null, ${t.attempts} integer not null default 0, ${t.availableAt} integer not null, ${t.reservedAt} integer null, ${t.reservedBy} text null, ${t.createdAt} integer not null)`,
        `create index if not exists ${q(`${jobs}_queue_available`)} on ${q(jobs)} (${t.queue}, ${t.availableAt})`,
        `create table if not exists ${q(failed)} (${t.id} integer primary key autoincrement, ${t.queue} text not null, ${t.name} text not null, ${t.payload} text not null, ${t.exception} text not null, ${t.failedAt} integer not null)`,
      ]
  }
}

/** Creates the queue tables if they do not exist yet. Run it from a migration or at deploy time. */
export async function createQueueTables(db: Database, jobs?: string, failed?: string): Promise<void> {
  for (const statement of queueTablesSql(db, jobs, failed)) await db.rawQuery(statement)
}

/** The auto-increment primary key definition of the history table, per dialect. */
function autoIdColumn(dialect: string): string {
  if (dialect === 'postgres') return 'bigserial primary key'
  if (dialect === 'mysql') return 'bigint auto_increment primary key'
  return 'integer primary key autoincrement'
}

/** The `features` columns of the jobs table, each with its name so `queueFeatureStatements` can skip the ones present. */
function featureColumnSql(db: Pick<Database, 'dialect'>, jobs: string): readonly { readonly name: string; readonly sql: string }[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const text = db.dialect.name === 'sqlite' ? 'text' : 'varchar(191)'
  const longText = db.dialect.name === 'mysql' ? 'longtext' : 'text'
  return [
    { name: 'priority', sql: `alter table ${q(jobs)} add column ${q('priority')} integer not null default 0` },
    { name: 'unique_key', sql: `alter table ${q(jobs)} add column ${q('unique_key')} ${text} null` },
    { name: 'trace', sql: `alter table ${q(jobs)} add column ${q('trace')} ${longText} null` },
  ]
}

function featureTableSql(db: Pick<Database, 'dialect'>, jobs: string, history: string): readonly string[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const text = db.dialect.name === 'sqlite' ? 'text' : 'varchar(191)'
  const longText = db.dialect.name === 'mysql' ? 'longtext' : 'text'
  const id = autoIdColumn(db.dialect.name)
  return [
    `create unique index if not exists ${q(`${jobs}_unique_key`)} on ${q(jobs)} (${q('unique_key')})`,
    `create table if not exists ${q(history)} (${q('id')} ${id}, ${q('job_id')} ${text} not null, ${q('queue')} ${text} not null, ${q('name')} ${text} not null, ${q('status')} varchar(16) not null, ${q('attempts')} integer not null, ${q('error')} text null, ${q('payload')} ${longText} null, ${q('unique_key')} ${text} null, ${q('started_at')} bigint null, ${q('finished_at')} bigint not null)`,
    `create index if not exists ${q(`${history}_queue_finished`)} on ${q(history)} (${q('queue')}, ${q('finished_at')})`,
  ]
}

/**
 * The signal table behind `waitForSignal`: one row per (job, signal name), holding the payload sent with it. The unique
 * index makes a second `queue.signal()` for the same pair update the row rather than add one.
 */
export function queueSignalStatements(db: Pick<Database, 'dialect'>, signals = 'factoria_job_signals'): readonly string[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const text = db.dialect.name === 'sqlite' ? 'text' : 'varchar(191)'
  const longText = db.dialect.name === 'mysql' ? 'longtext' : 'text'
  const id = autoIdColumn(db.dialect.name)
  return [
    `create table if not exists ${q(signals)} (${q('id')} ${id}, ${q('job_id')} varchar(64) not null, ${q('name')} ${text} not null, ${q('payload')} ${longText} null, ${q('created_at')} bigint not null)`,
    `create unique index if not exists ${q(`${signals}_job_name`)} on ${q(signals)} (${q('job_id')}, ${q('name')})`,
  ]
}

/**
 * The chain and batch columns of the jobs table, and the batches table. `existingColumns` skips the columns already
 * present, so re-running is a no-op (the same rule as `queueFeatureStatements`).
 */
export function queueFlowStatements(db: Pick<Database, 'dialect'>, existingColumns: readonly string[], jobs = 'factoria_jobs', batches = 'factoria_job_batches'): readonly string[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const text = db.dialect.name === 'sqlite' ? 'text' : 'varchar(191)'
  const present = new Set(existingColumns)
  const columns: string[] = []
  if (!present.has('chain')) columns.push(`alter table ${q(jobs)} add column ${q('chain')} text null`)
  if (!present.has('batch_id')) columns.push(`alter table ${q(jobs)} add column ${q('batch_id')} varchar(36) null`)
  return [
    ...columns,
    `create table if not exists ${q(batches)} (${q('id')} varchar(36) primary key, ${q('name')} ${text} null, ${q('total')} integer not null, ${q('pending')} integer not null, ${q('failed')} integer not null default 0, ${q('options')} text not null, ${q('created_at')} bigint not null, ${q('finished_at')} bigint null, ${q('cancelled_at')} bigint null)`,
    `create index if not exists ${q(`${jobs}_batch`)} on ${q(jobs)} (${q('batch_id')})`,
  ]
}

/** The rate-window table behind `rateLimit`: one row per job name, the window it started and the starts in it. */
export function queueLimitsSql(db: Pick<Database, 'dialect'>, rates = 'factoria_job_rates'): readonly string[] {
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  const text = db.dialect.name === 'sqlite' ? 'text' : 'varchar(191)'
  return [`create table if not exists ${q(rates)} (${q('name')} ${text} primary key, ${q('window_start')} bigint not null, ${q('count')} integer not null)`]
}

/**
 * The statements that add the missing `features` columns to the jobs table, then create the unique index and
 * the history table. `existingColumns` are the jobs table's current column names, so re-running is a no-op.
 * Internal: the public entry points are `createQueueFeatureTables` and `queueFeaturesMigration`.
 */
export function queueFeatureStatements(db: Pick<Database, 'dialect'>, existingColumns: readonly string[], jobs = 'factoria_jobs', history = 'factoria_job_history'): readonly string[] {
  const present = new Set(existingColumns)
  const columns = featureColumnSql(db, jobs).filter((column) => !present.has(column.name)).map((column) => column.sql)
  return [...columns, ...featureTableSql(db, jobs, history)]
}

/**
 * Creates what the `features` of the database driver need: the priority, unique-key and trace columns on the jobs
 * table, the unique index, and the job history table. Idempotent. `queueFeaturesMigration()` is the migration form.
 */
export async function createQueueFeatureTables(db: Database, jobs = 'factoria_jobs', history = 'factoria_job_history'): Promise<void> {
  const existing = (await db.schema.columns(jobs)).map((column) => column.name)
  for (const statement of queueFeatureStatements(db, existing, jobs, history)) await db.rawQuery(statement)
}

/** Creates the rate-window table if it is missing. Idempotent, so `ensure()` can run it on every start. */
export async function ensureLimitTable(db: Database, rates = 'factoria_job_rates'): Promise<void> {
  for (const statement of queueLimitsSql(db, rates)) await db.rawQuery(statement)
}

/** Creates the signal table if it is missing. Idempotent, so `ensure()` can run it on every start. */
export async function ensureSignalTable(db: Database, signals = 'factoria_job_signals'): Promise<void> {
  for (const statement of queueSignalStatements(db, signals)) await db.rawQuery(statement)
}

/** Builds `sql` with dialect placeholders from `?` markers. */
const compile = (target: Queryable, sql: string): string => {
  let index = 0
  return sql.replace(/\?/g, () => target.dialect.placeholder(index++))
}
const quote = (target: Queryable) => (name: string): string => target.dialect.quoteIdentifier(name)

/**
 * Marks a stored payload that carries the dispatcher's actor: `{"$fct:job":1,"payload":…,"actor":…}`.
 * Only jobs dispatched with an actor are wrapped, so rows without one keep the plain payload JSON they
 * always had, and rows without the envelope read back as "no actor".
 */
const ENVELOPE = '$fct:job'

function asEnvelope(value: unknown): { readonly payload: unknown; readonly actor: Actor | null } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record[ENVELOPE] !== 1 || Object.keys(record).length !== 3 || !('payload' in record) || !('actor' in record)) return undefined
  const actor = record.actor
  if (actor !== null && typeof actor !== 'object') return undefined
  return { payload: record.payload, actor: actor as Actor | null }
}

function encodePayload(payload: unknown, actor: Actor | undefined): string {
  // A payload that itself looks like an envelope is wrapped too (actor null), so it reads back intact.
  if (actor === undefined && asEnvelope(payload) === undefined) return JSON.stringify(payload)
  return JSON.stringify({ [ENVELOPE]: 1, payload, actor: actor ?? null })
}

/**
 * Engine codes of a unique violation, as `@factoria-js/database` reports them in `FCT_E071`'s `meta.engineCode`:
 * PostgreSQL SQLSTATE, MySQL, SQL Server, Oracle, and SQLite's SQLITE_CONSTRAINT_UNIQUE (2067).
 */
const UNIQUE_ENGINE_CODES: readonly unknown[] = ['23505', 'ER_DUP_ENTRY', 2627, 'ORA-00001', 2067]

function isUniqueViolation(error: unknown): boolean {
  return isFactoriaError(error) && error.code === 'FCT_E071' && UNIQUE_ENGINE_CODES.includes(error.meta?.engineCode)
}

/** A flow payload stored as plain JSON. Chain and batch steps are dispatched without an actor, so there is no envelope. */
function encodePayloadRaw(payload: unknown): string {
  return JSON.stringify(payload ?? null)
}

type Warn = (fields: Record<string, unknown>, message: string) => void

/**
 * The payload and actor of a stored row. An invalid actor is dropped with a warning, never thrown:
 * a job must not fail permanently (and land in the failed table) because of who dispatched it.
 */
function decodePayload(text: string, warn: Warn, where: Record<string, unknown>): { readonly payload: unknown; readonly actor?: Actor } {
  const parsed = JSON.parse(text) as unknown
  const envelope = asEnvelope(parsed)
  if (envelope === undefined) return { payload: parsed }
  if (envelope.actor === null) return { payload: envelope.payload }
  const checked = validActor(envelope.actor)
  if ('actor' in checked) return { payload: envelope.payload, actor: checked.actor }
  warn({ ...where, reason: checked.reason }, `Dropped an invalid actor from a stored job (${checked.reason}); the job runs without an actor.`)
  return { payload: envelope.payload }
}

const defaultWarn: Warn = (fields, message) => process.emitWarning(message, { code: 'FCT_QUEUE_INVALID_ACTOR', detail: JSON.stringify(fields) })

/**
 * The `database` queue driver. Reservation is race-free without an external lock:
 * - PostgreSQL / MySQL / MariaDB: `SELECT … FOR UPDATE SKIP LOCKED` then `UPDATE`, in one transaction;
 * - SQLite: one atomic `UPDATE … WHERE id = (SELECT … LIMIT 1) … RETURNING *`.
 * Reserving counts an attempt, so a job whose worker crashed cannot loop forever.
 */
export function databaseQueueDriver(options: DatabaseDriverOptions): QueueDriver {
  const jobsTable = options.table ?? 'factoria_jobs'
  const failedTable = options.failedTable ?? 'factoria_failed_jobs'
  const visibilityMs = options.visibilityMs ?? 300_000
  const warn: Warn = options.logger === undefined ? defaultWarn : (fields, message) => options.logger?.warn(fields, message)
  const features = options.features === true
  const keepCompleted = features && options.keepCompleted === true
  const keepFailed = features && options.keepFailed === true
  const historyTable = 'factoria_job_history'
  const ratesTable = 'factoria_job_rates'
  const batchesTable = 'factoria_job_batches'
  const signalsTable = 'factoria_job_signals'
  /** Reservation order: plain `id` order when the features are off, so the SQL stays as it was. */
  const order = (q: (name: string) => string): string => (features ? `${q('priority')}, ${q('available_at')}, ${q('id')}` : q('id'))
  const toReserved = (row: Row, attemptsBefore: number, startedAt?: number): ReservedJob => ({
    id: Number(row.id),
    queue: String(row.queue),
    name: String(row.name),
    ...decodePayload(String(row.payload), warn, { job: String(row.name), jobId: Number(row.id) }),
    attempts: attemptsBefore,
    ...(features && row.unique_key != null ? { uniqueKey: String(row.unique_key) } : {}),
    ...(features && startedAt !== undefined ? { startedAt } : {}),
    ...(features && row.trace != null ? { trace: JSON.parse(String(row.trace)) as Record<string, string> } : {}),
    ...(features && row.chain != null ? { chain: String(row.chain) } : {}),
    ...(features && row.batch_id != null ? { batchId: String(row.batch_id) } : {}),
  })
  // A park's deadline is stored as a signal row under a reserved name, so no column is added to the jobs table.
  const DEADLINE_SIGNAL = '$fct:wait-deadline'
  let ready: Promise<void> | undefined

  const db = (): Database => options.database()
  const ensure = (): Promise<void> => {
    if (options.autoCreate === false) return Promise.resolve()
    ready ??= createQueueTables(db(), jobsTable, failedTable)
      .then(() => (features ? createQueueFeatureTables(db(), jobsTable, historyTable) : undefined))
      .then(() => (features ? ensureLimitTable(db()) : undefined))
      .then(() => (features ? ensureSignalTable(db()) : undefined))
      .catch((error: unknown) => {
        ready = undefined
        throw error
      })
    return ready
  }

  async function reserveLocking(database: Database, queue: string, workerId: string, now: number): Promise<ReservedJob | null> {
    return database.transaction(async (trx) => {
      const q = quote(trx)
      const picked = await trx.rawQuery(
        compile(trx, `select * from ${q(jobsTable)} where ${q('queue')} = ? and ${q('available_at')} <= ? and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) order by ${order(q)} limit 1 for update skip locked`),
        [queue, now, now - visibilityMs],
      )
      const row = picked.rows[0]
      if (row === undefined) return null
      await trx.rawQuery(
        compile(trx, `update ${q(jobsTable)} set ${q('reserved_at')} = ?, ${q('reserved_by')} = ?, ${q('attempts')} = ${q('attempts')} + 1 where ${q('id')} = ?`),
        [now, workerId, row.id ?? null],
      )
      return toReserved(row, Number(row.attempts), now)
    })
  }

  /** Other workers' reserved jobs of the same name that are still inside the visibility window (this job excluded). */
  async function countRunning(database: Database, job: ReservedJob, now: number): Promise<number> {
    const q = quote(database)
    const result = await database.rawQuery(
      compile(database, `select count(*) as ${q('total')} from ${q(jobsTable)} where ${q('name')} = ? and ${q('reserved_at')} is not null and ${q('reserved_at')} > ? and ${q('id')} <> ?`),
      [job.name, now - visibilityMs, Number(job.id)],
    )
    return Number(result.rows[0]?.total ?? 0)
  }

  /**
   * Takes one start from the job's rate window. A window older than `perMs` restarts at `now`. Returns false when the
   * window already has `max` starts. Inside a transaction: the window row is locked (`for update`) where the engine
   * supports it, and SQLite serialises writers.
   */
  async function takeRateSlot(database: Database, name: string, rate: RateLimit, now: number): Promise<boolean> {
    return database.transaction(async (trx) => {
      const q = quote(trx)
      const lock = database.dialect.name === 'sqlite' ? '' : ' for update'
      const found = await trx.rawQuery(compile(trx, `select ${q('window_start')}, ${q('count')} from ${q(ratesTable)} where ${q('name')} = ?${lock}`), [name])
      const row = found.rows[0]
      if (row === undefined) {
        await trx.rawQuery(compile(trx, `insert into ${q(ratesTable)} (${q('name')}, ${q('window_start')}, ${q('count')}) values (?, ?, 1)`), [name, now])
        return true
      }
      const windowStart = Number(row.window_start)
      const starts = windowStart <= now - rate.perMs ? 0 : Number(row.count)
      if (starts >= rate.max) return false
      await trx.rawQuery(
        compile(trx, `update ${q(ratesTable)} set ${q('window_start')} = ?, ${q('count')} = ? where ${q('name')} = ?`),
        [windowStart <= now - rate.perMs ? now : windowStart, starts + 1, name],
      )
      return true
    })
  }

  /** The stored shape of a batch's callbacks and options. `catch`/`then`/`finally` are `StoredCallback` data. */
  type StoredBatchOptions = { readonly then?: StoredCallback; readonly catch?: StoredCallback; readonly finally?: StoredCallback; readonly allowFailures?: boolean }

  /** A job row written from a flow: dispatched now (or at `availableAt`), with the chain's remaining steps in `chain`. */
  const insertFlowStepSql = (target: Queryable): string => {
    const q = quote(target)
    return compile(target, `insert into ${q(jobsTable)} (${q('queue')}, ${q('name')}, ${q('payload')}, ${q('attempts')}, ${q('available_at')}, ${q('created_at')}, ${q('chain')}) values (?, ?, ?, 0, ?, ?, ?)`)
  }

  /** Removes a job's signal rows (its signals and its park deadline) once it finished for good. */
  async function deleteSignals(target: Transaction, jobId: string | number): Promise<void> {
    const q = quote(target)
    await target.rawQuery(compile(target, `delete from ${q(signalsTable)} where ${q('job_id')} = ?`), [String(jobId)])
  }

  /** Dispatches a batch callback: a job row whose payload carries `{ batchId }`. */
  async function insertCallback(trx: Transaction, callback: StoredCallback, batchId: unknown): Promise<void> {
    const base = typeof callback.payload === 'object' && callback.payload !== null && !Array.isArray(callback.payload) ? (callback.payload as Record<string, unknown>) : {}
    await trx.rawQuery(insertFlowStepSql(trx), [callback.queue, callback.name, encodePayloadRaw({ ...base, batchId }), Date.now(), Date.now(), null])
  }

  /**
   * Applies a finished job's flow inside the caller's transaction. A batch counter is decremented (and `failed` raised
   * on a final failure) and read back in the same transaction, so each callback is dispatched by exactly one transition:
   * `then` or `catch` when `pending` reaches 0 (or, for `catch` with allowFailures off, at the first failure), and `finally`
   * at the same point. A chain's next step is dispatched here too; a failed step dispatches the chain's catch.
   */
  async function applyFlow(trx: Transaction, flow: FlowEffects, status: 'completed' | 'failed'): Promise<void> {
    const q = quote(trx)
    if (flow.next !== undefined && status === 'completed') {
      await trx.rawQuery(insertFlowStepSql(trx), [flow.next.queue, flow.next.name, encodePayloadRaw(flow.next.payload), flow.next.availableAt, Date.now(), flow.next.chain ?? null])
    }
    if (flow.catch !== undefined && status === 'failed') {
      await trx.rawQuery(insertFlowStepSql(trx), [flow.catch.queue, flow.catch.name, encodePayloadRaw(flow.catch.payload), Date.now(), Date.now(), null])
    }
    if (flow.batch === undefined) return
    const failedNow = flow.batch.failed ? 1 : 0
    await trx.rawQuery(
      compile(trx, `update ${q(batchesTable)} set ${q('pending')} = ${q('pending')} - 1, ${q('failed')} = ${q('failed')} + ? where ${q('id')} = ? and ${q('pending')} > 0`),
      [failedNow, flow.batch.id],
    )
    const found = await trx.rawQuery(compile(trx, `select * from ${q(batchesTable)} where ${q('id')} = ?`), [flow.batch.id])
    const row = found.rows[0]
    // A cancelled batch dispatched its only callback (`finally`) when it was cancelled: a job that was already
    // running when the cancel came must not dispatch `catch`, `then` or a second `finally`.
    if (row === undefined || (row.cancelled_at !== null && row.cancelled_at !== undefined)) return
    const pending = Number(row.pending)
    const failed = Number(row.failed)
    const batchOptions = JSON.parse(String(row.options)) as StoredBatchOptions
    // The transition that moves a counter to zero, or to the first failure, owns the callbacks: no other transaction can
    // see the same value, because the update above and this read happen in one transaction.
    const firstFailure = flow.batch.failed && failed === 1 && batchOptions.allowFailures !== true
    if (firstFailure && batchOptions.catch !== undefined) await insertCallback(trx, batchOptions.catch, row.id)
    if (pending !== 0) return
    await trx.rawQuery(compile(trx, `update ${q(batchesTable)} set ${q('finished_at')} = ? where ${q('id')} = ? and ${q('finished_at')} is null`), [Date.now(), flow.batch.id])
    if (batchOptions.finally !== undefined) await insertCallback(trx, batchOptions.finally, row.id)
    // `then` runs when nothing failed, or when failures are allowed. `catch` is only ever dispatched at the first failure
    // (and only when allowFailures is off), so the final transition never repeats it.
    if (failed === 0 || batchOptions.allowFailures === true) {
      if (batchOptions.then !== undefined) await insertCallback(trx, batchOptions.then, row.id)
    }
  }

  async function reserveAtomic(database: Database, queue: string, workerId: string, now: number): Promise<ReservedJob | null> {
    const q = quote(database)
    const result = await database.rawQuery(
      compile(
        database,
        `update ${q(jobsTable)} set ${q('reserved_at')} = ?, ${q('reserved_by')} = ?, ${q('attempts')} = ${q('attempts')} + 1 where ${q('id')} = (select ${q('id')} from ${q(jobsTable)} where ${q('queue')} = ? and ${q('available_at')} <= ? and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) order by ${order(q)} limit 1) and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) returning *`,
      ),
      [now, workerId, queue, now, now - visibilityMs, now - visibilityMs],
    )
    const row = result.rows[0]
    return row === undefined ? null : toReserved(row, Number(row.attempts) - 1, now)
  }

  const insertSql = (target: Queryable): string => {
    const q = quote(target)
    return compile(target, `insert into ${q(jobsTable)} (${q('queue')}, ${q('name')}, ${q('payload')}, ${q('attempts')}, ${q('available_at')}, ${q('created_at')}) values (?, ?, ?, 0, ?, ?)`)
  }

  /** The insert with the `features` columns. Flag-off writes keep using `insertSql`. */
  const insertFeatureSql = (target: Queryable, returning: boolean): string => {
    const q = quote(target)
    return compile(target, `insert into ${q(jobsTable)} (${q('queue')}, ${q('name')}, ${q('payload')}, ${q('attempts')}, ${q('available_at')}, ${q('created_at')}, ${q('priority')}, ${q('unique_key')}, ${q('trace')}) values (?, ?, ?, 0, ?, ?, ?, ?, ?)${returning ? ` returning ${q('id')}` : ''}`)
  }

  /** Writes one job row inside `target` and resolves its id (undefined when the engine reports none). */
  async function insertFeatureRow(target: QueueTransaction, owner: Database, input: PushInput, uniqueKey: string | null, availableAt: number): Promise<number | undefined> {
    const bindings: DbValue[] = [input.queue, input.name, encodePayload(input.payload, input.actor), availableAt, Date.now(), input.priority ?? 0, uniqueKey, input.trace === undefined ? null : JSON.stringify(input.trace)]
    const result = (await target.rawQuery(insertFeatureSql(owner, owner.dialect.supportsReturning), bindings)) as QueryResult
    const id = result.rows[0]?.id ?? result.insertId
    return id === undefined ? undefined : Number(id)
  }

  /** True when a completed job with `key` finished after `since`; `forMs` of `unique` reads the kept history. */
  async function completedSince(target: QueueTransaction, owner: Database, key: string, since: number): Promise<boolean> {
    const q = quote(owner)
    const result = (await target.rawQuery(compile(owner, `select ${q('id')} from ${q(historyTable)} where ${q('unique_key')} = ? and ${q('status')} = ? and ${q('finished_at')} > ? limit 1`), [key, 'completed', since])) as QueryResult
    return result.rows.length > 0
  }

  /** Records a finished job in the history table, inside the caller's transaction. */
  async function recordHistory(target: Transaction, job: ReservedJob, status: HistoryStatus, error: string | null): Promise<void> {
    const q = quote(target)
    await target.rawQuery(
      compile(target, `insert into ${q(historyTable)} (${q('job_id')}, ${q('queue')}, ${q('name')}, ${q('status')}, ${q('attempts')}, ${q('error')}, ${q('payload')}, ${q('unique_key')}, ${q('started_at')}, ${q('finished_at')}) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      [String(job.id), job.queue, job.name, status, job.attempts + 1, error, status === 'failed' ? JSON.stringify(job.payload ?? null) : null, job.uniqueKey ?? null, job.startedAt ?? null, Date.now()],
    )
  }

  /** Dispatch with the `features` on: priority, unique key, debounce key and trace. */
  async function pushFeatures(input: PushInput): Promise<DispatchResult> {
    const unique = input.unique
    const debounce = input.debounce
    if (unique !== undefined && debounce !== undefined) throw new FactoriaError('FCT_E144', 'A dispatch takes a unique key or a debounce key, not both.', { meta: { job: input.name } })
    if (unique?.forMs !== undefined && !keepCompleted) throw new FactoriaError('FCT_E144', 'unique.forMs needs keepCompleted: true on the database driver, which keeps the finished jobs the window is checked against.', { meta: { job: input.name } })
    if (input.transaction === undefined) await ensure()
    const owner = db()
    const q = quote(owner)
    const target: QueueTransaction = input.transaction ?? owner
    const now = Date.now()
    try {
      if (unique !== undefined) {
        if (unique.forMs !== undefined && (await completedSince(target, owner, unique.key, now - unique.forMs))) return { dispatched: false, reason: 'duplicate' }
        const id = await insertFeatureRow(target, owner, input, unique.key, input.availableAt)
        return id === undefined ? { dispatched: true } : { dispatched: true, id }
      }
      if (debounce !== undefined) {
        // A pending job with the key takes the new payload and waits `ms` more; otherwise a row is written.
        const debounced = async (trx: QueueTransaction): Promise<DispatchResult> => {
          const availableAt = now + debounce.ms
          const updated = (await trx.rawQuery(
            compile(owner, `update ${q(jobsTable)} set ${q('payload')} = ?, ${q('available_at')} = ? where ${q('unique_key')} = ? and ${q('reserved_at')} is null`),
            [encodePayload(input.payload, input.actor), availableAt, debounce.key],
          )) as QueryResult
          if (updated.rowCount > 0) return { dispatched: true, reason: 'debounced' }
          const id = await insertFeatureRow(trx, owner, input, debounce.key, availableAt)
          return id === undefined ? { dispatched: true } : { dispatched: true, id }
        }
        return input.transaction === undefined ? await owner.transaction(debounced) : await debounced(input.transaction)
      }
      const id = await insertFeatureRow(target, owner, input, null, input.availableAt)
      return id === undefined ? { dispatched: true } : { dispatched: true, id }
    } catch (error) {
      // A duplicate key: the pending or running job (or, with a debounce, a running one) already holds it.
      if ((unique !== undefined || debounce !== undefined) && isUniqueViolation(error)) return { dispatched: false, reason: 'duplicate' }
      throw error
    }
  }

  return {
    name: 'database',

    async push(input) {
      if (features) return pushFeatures(input)
      if (input.priority !== undefined || input.unique !== undefined || input.debounce !== undefined) {
        throw new FactoriaError('FCT_E144', 'Priority, unique and debounce options need features: true on the database driver.', { meta: { job: input.name } })
      }
      const bindings: DbValue[] = [input.queue, input.name, encodePayload(input.payload, input.actor), input.availableAt, Date.now()]
      if (input.transaction !== undefined) {
        // Outbox: the row is written inside the caller's transaction, so a rollback drops it. Only the
        // transaction is used here (never `db`): a SQLite transaction holds its connection.
        const dialectOwner = db()
        await (input.transaction as QueueTransaction).rawQuery(insertSql(dialectOwner), bindings)
        return
      }
      await ensure()
      const database = db()
      await database.rawQuery(insertSql(database), bindings)
    },

    async reserve(queue, workerId, now) {
      await ensure()
      const database = db()
      return database.dialect.name === 'sqlite' ? reserveAtomic(database, queue, workerId, now) : reserveLocking(database, queue, workerId, now)
    },

    admit: features
      ? async (job, limits, now) => {
          await ensure()
          const database = db()
          if (limits.concurrency !== undefined) {
            const running = await countRunning(database, job, now)
            if (running >= limits.concurrency) return false
          }
          if (limits.rateLimit === undefined) return true
          try {
            return await takeRateSlot(database, job.name, limits.rateLimit, now)
          } catch (error) {
            // Two workers can both find no window row and both insert it (`for update` locks nothing that does
            // not exist yet): the loser hits the primary key. The row exists now, so one retry takes the lock.
            if (!isUniqueViolation(error)) throw error
            return takeRateSlot(database, job.name, limits.rateLimit, now)
          }
        }
      : undefined,

    parkJob: features
      ? async (job, availableAt, deadline) => {
          const database = db()
          const q = quote(database)
          await database.transaction(async (trx) => {
            // Release without counting the attempt, and record the deadline (if any) as a reserved signal row.
            await trx.rawQuery(
              compile(trx, `update ${q(jobsTable)} set ${q('reserved_at')} = null, ${q('reserved_by')} = null, ${q('available_at')} = ?, ${q('attempts')} = case when ${q('attempts')} > 0 then ${q('attempts')} - 1 else 0 end where ${q('id')} = ?`),
              [availableAt, Number(job.id)],
            )
            if (deadline === undefined) return
            const jobId = String(job.id)
            const existing = await trx.rawQuery(compile(trx, `select ${q('id')} from ${q(signalsTable)} where ${q('job_id')} = ? and ${q('name')} = ?`), [jobId, DEADLINE_SIGNAL])
            if (existing.rows[0] === undefined) {
              await trx.rawQuery(compile(trx, `insert into ${q(signalsTable)} (${q('job_id')}, ${q('name')}, ${q('payload')}, ${q('created_at')}) values (?, ?, ?, ?)`), [jobId, DEADLINE_SIGNAL, JSON.stringify(deadline), Date.now()])
            } else {
              await trx.rawQuery(compile(trx, `update ${q(signalsTable)} set ${q('payload')} = ? where ${q('job_id')} = ? and ${q('name')} = ?`), [JSON.stringify(deadline), jobId, DEADLINE_SIGNAL])
            }
          })
        }
      : undefined,

    readDeadline: features
      ? async (jobId) => {
          const database = db()
          const q = quote(database)
          const found = await database.rawQuery(compile(database, `select ${q('payload')} from ${q(signalsTable)} where ${q('job_id')} = ? and ${q('name')} = ?`), [String(jobId), DEADLINE_SIGNAL])
          const row = found.rows[0]
          return row === undefined || row.payload === null || row.payload === undefined ? undefined : (JSON.parse(String(row.payload)) as number)
        }
      : undefined,

    readSignal: features
      ? async (jobId, name) => {
          await ensure()
          const database = db()
          const q = quote(database)
          const found = await database.rawQuery(compile(database, `select ${q('payload')} from ${q(signalsTable)} where ${q('job_id')} = ? and ${q('name')} = ?`), [String(jobId), name])
          const row = found.rows[0]
          if (row === undefined) return { none: true as const }
          return { none: false as const, payload: row.payload === null || row.payload === undefined ? undefined : JSON.parse(String(row.payload)) as unknown }
        }
      : undefined,

    sendSignal: features
      ? async (jobId, name, payload, now) => {
          await ensure()
          const database = db()
          const q = quote(database)
          // The job must exist: a signal for an unknown job is refused, and nothing is stored.
          const job = await database.rawQuery(compile(database, `select ${q('id')} from ${q(jobsTable)} where ${q('id')} = ?`), [Number(jobId)])
          if (job.rows[0] === undefined) return false
          return database.transaction(async (trx) => {
            // Select, then insert or update: the same dialect-neutral pattern as the rate window, with no engine-specific upsert.
            const existing = await trx.rawQuery(compile(trx, `select ${q('id')} from ${q(signalsTable)} where ${q('job_id')} = ? and ${q('name')} = ?`), [String(jobId), name])
            const encoded = JSON.stringify(payload ?? null)
            if (existing.rows[0] === undefined) {
              await trx.rawQuery(compile(trx, `insert into ${q(signalsTable)} (${q('job_id')}, ${q('name')}, ${q('payload')}, ${q('created_at')}) values (?, ?, ?, ?)`), [String(jobId), name, encoded, now])
            } else {
              await trx.rawQuery(compile(trx, `update ${q(signalsTable)} set ${q('payload')} = ?, ${q('created_at')} = ? where ${q('job_id')} = ? and ${q('name')} = ?`), [encoded, now, String(jobId), name])
            }
            await trx.rawQuery(compile(trx, `update ${q(jobsTable)} set ${q('available_at')} = ? where ${q('id')} = ?`), [now, Number(jobId)])
            return true
          })
        }
      : undefined,

    pushFlow: features
      ? async (steps, batch) => {
          await ensure()
          const owner = db()
          const insertStep = async (target: Transaction, step: PushInput, batchId: string | null): Promise<number | undefined> => {
            const q = quote(target)
            const bindings: DbValue[] = [step.queue, step.name, encodePayloadRaw(step.payload), step.availableAt, Date.now(), step.chain ?? null, batchId]
            const sql = compile(target, `insert into ${q(jobsTable)} (${q('queue')}, ${q('name')}, ${q('payload')}, ${q('attempts')}, ${q('available_at')}, ${q('created_at')}, ${q('chain')}, ${q('batch_id')}) values (?, ?, ?, 0, ?, ?, ?, ?)${owner.dialect.supportsReturning ? ` returning ${q('id')}` : ''}`)
            const result = (await target.rawQuery(sql, bindings)) as QueryResult
            const id = result.rows[0]?.id ?? result.insertId
            return id === undefined ? undefined : Number(id)
          }
          return owner.transaction(async (trx) => {
            if (batch !== undefined) {
              const q = quote(trx)
              await trx.rawQuery(
                compile(trx, `insert into ${q(batchesTable)} (${q('id')}, ${q('name')}, ${q('total')}, ${q('pending')}, ${q('failed')}, ${q('options')}, ${q('created_at')}) values (?, ?, ?, ?, 0, ?, ?)`),
                [batch.id, batch.name ?? null, batch.total, batch.total, JSON.stringify(batch.options), Date.now()],
              )
            }
            // A chain is one runnable row: its first step. The rest wait in that row's `chain` column until it completes.
            // A batch's jobs are all runnable at once, so each is a row.
            const runnable = batch === undefined ? steps.slice(0, 1) : steps
            let first: number | undefined
            for (const [index, step] of runnable.entries()) {
              const id = await insertStep(trx, step, batch?.id ?? null)
              if (index === 0) first = id
            }
            return first === undefined ? { dispatched: true } : { dispatched: true, id: first }
          })
        }
      : undefined,

    findBatch: features
      ? async (id) => {
          await ensure()
          const database = db()
          const q = quote(database)
          const found = await database.rawQuery(compile(database, `select * from ${q(batchesTable)} where ${q('id')} = ?`), [id])
          const row = found.rows[0]
          if (row === undefined) return undefined
          const total = Number(row.total)
          const pending = Number(row.pending)
          return {
            id: String(row.id),
            name: row.name === null || row.name === undefined ? null : String(row.name),
            total,
            pending,
            failed: Number(row.failed),
            progress: total === 0 ? 100 : Math.round(((total - pending) / total) * 100),
            finishedAt: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
            cancelledAt: row.cancelled_at === null || row.cancelled_at === undefined ? null : Number(row.cancelled_at),
          }
        }
      : undefined,

    cancelBatch: features
      ? async (id, now) => {
          await ensure()
          const database = db()
          const q = quote(database)
          return database.transaction(async (trx) => {
            await trx.rawQuery(compile(trx, `update ${q(batchesTable)} set ${q('cancelled_at')} = ? where ${q('id')} = ? and ${q('cancelled_at')} is null`), [now, id])
            // Only unreserved rows: a running job finishes and reports through `applyFlow`, which sees the cancellation.
            const removed = await trx.rawQuery(compile(trx, `delete from ${q(jobsTable)} where ${q('batch_id')} = ? and ${q('reserved_at')} is null`), [id])
            // `finally` still runs on cancel, once: the cancel transition is the only one that dispatches it here.
            const found = await trx.rawQuery(compile(trx, `select ${q('options')} from ${q(batchesTable)} where ${q('id')} = ? and ${q('cancelled_at')} = ?`), [id, now])
            const stored = found.rows[0]
            if (stored !== undefined) {
              const cancelOptions = JSON.parse(String(stored.options)) as StoredBatchOptions
              if (cancelOptions.finally !== undefined) await insertCallback(trx, cancelOptions.finally, id)
            }
            return removed.rowCount
          })
        }
      : undefined,

    async complete(job, flow) {
      const database = db()
      const q = quote(database)
      if (!keepCompleted && flow === undefined && !features) {
        await database.rawQuery(compile(database, `delete from ${q(jobsTable)} where ${q('id')} = ?`), [Number(job.id)])
        return
      }
      await database.transaction(async (trx) => {
        if (keepCompleted) await recordHistory(trx, job, 'completed', null)
        await trx.rawQuery(compile(trx, `delete from ${q(jobsTable)} where ${q('id')} = ?`), [Number(job.id)])
        if (features) await deleteSignals(trx, job.id)
        if (flow !== undefined) await applyFlow(trx, flow, 'completed')
      })
    },

    async release(job, availableAt, releaseOptions) {
      const database = db()
      const q = quote(database)
      if (features && releaseOptions?.refund === true) {
        await database.rawQuery(
          compile(database, `update ${q(jobsTable)} set ${q('reserved_at')} = null, ${q('reserved_by')} = null, ${q('available_at')} = ?, ${q('attempts')} = case when ${q('attempts')} > 0 then ${q('attempts')} - 1 else 0 end where ${q('id')} = ?`),
          [availableAt, Number(job.id)],
        )
        return
      }
      await database.rawQuery(
        compile(database, `update ${q(jobsTable)} set ${q('reserved_at')} = null, ${q('reserved_by')} = null, ${q('available_at')} = ? where ${q('id')} = ?`),
        [availableAt, Number(job.id)],
      )
    },

    async fail(job, error, flow) {
      const database = db()
      await database.transaction(async (trx) => {
        const q = quote(trx)
        await trx.rawQuery(
          compile(trx, `insert into ${q(failedTable)} (${q('queue')}, ${q('name')}, ${q('payload')}, ${q('exception')}, ${q('failed_at')}) values (?, ?, ?, ?, ?)`),
          [job.queue, job.name, encodePayload(job.payload, job.actor), error.stack ?? error.message, Date.now()],
        )
        if (keepFailed) await recordHistory(trx, job, 'failed', error.stack ?? error.message)
        await trx.rawQuery(compile(trx, `delete from ${q(jobsTable)} where ${q('id')} = ?`), [Number(job.id)])
        if (features) await deleteSignals(trx, job.id)
        if (flow !== undefined) await applyFlow(trx, flow, 'failed')
      })
    },

    async failed() {
      await ensure()
      const database = db()
      const q = quote(database)
      const result = await database.rawQuery(`select * from ${q(failedTable)} order by ${q('id')}`)
      return result.rows.map((row): FailedJob => ({
        id: Number(row.id),
        queue: String(row.queue),
        name: String(row.name),
        ...decodePayload(String(row.payload), warn, { failedJob: String(row.name), failedJobId: Number(row.id) }),
        exception: String(row.exception),
        failedAt: Temporal.Instant.fromEpochMilliseconds(Number(row.failed_at)).toString(),
      }))
    },

    async retryFailed(id) {
      await ensure()
      return db().transaction(async (trx) => {
        const q = quote(trx)
        const found = await trx.rawQuery(compile(trx, `select * from ${q(failedTable)} where ${q('id')} = ?`), [Number(id)])
        const row = found.rows[0]
        if (row === undefined) return false
        await trx.rawQuery(insertSql(trx), [String(row.queue), String(row.name), String(row.payload), 0, Date.now()])
        await trx.rawQuery(compile(trx, `delete from ${q(failedTable)} where ${q('id')} = ?`), [Number(id)])
        return true
      })
    },

    async history(query: HistoryQuery): Promise<readonly JobHistoryEntry[]> {
      if (!features) return []
      await ensure()
      const database = db()
      const q = quote(database)
      const filters: string[] = []
      const bindings: DbValue[] = []
      if (query.status !== undefined) {
        filters.push(`${q('status')} = ?`)
        bindings.push(query.status)
      }
      if (query.queue !== undefined) {
        filters.push(`${q('queue')} = ?`)
        bindings.push(query.queue)
      }
      if (query.since !== undefined) {
        filters.push(`${q('finished_at')} >= ?`)
        bindings.push(query.since)
      }
      const where = filters.length === 0 ? '' : ` where ${filters.join(' and ')}`
      const requested = Math.trunc(Number(query.limit ?? 100))
      const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 1000) : 100
      const result = await database.rawQuery(
        compile(database, `select * from ${q(historyTable)}${where} order by ${q('finished_at')} desc, ${q('id')} desc limit ${limit}`),
        bindings,
      )
      return result.rows.map((row): JobHistoryEntry => ({
        jobId: String(row.job_id),
        queue: String(row.queue),
        name: String(row.name),
        status: row.status as HistoryStatus,
        attempts: Number(row.attempts),
        error: row.error === null || row.error === undefined ? null : String(row.error),
        ...(row.status === 'failed' && row.payload !== null && row.payload !== undefined ? { payload: JSON.parse(String(row.payload)) as unknown } : {}),
        ...(row.unique_key === null || row.unique_key === undefined ? {} : { uniqueKey: String(row.unique_key) }),
        startedAt: row.started_at === null || row.started_at === undefined ? '' : Temporal.Instant.fromEpochMilliseconds(Number(row.started_at)).toString(),
        finishedAt: Temporal.Instant.fromEpochMilliseconds(Number(row.finished_at)).toString(),
      }))
    },

    async pruneHistory(olderThanMs, now) {
      if (!features) return 0
      const age = olderThanMs ?? options.pruneMs
      if (age === undefined) throw new FactoriaError('FCT_E144', 'queue.prune() needs an age: pass olderThanMs or set pruneMs on the database driver.', { meta: {} })
      await ensure()
      const database = db()
      const q = quote(database)
      const result = await database.rawQuery(compile(database, `delete from ${q(historyTable)} where ${q('finished_at')} < ?`), [now - age])
      return result.rowCount
    },

    async size(queue) {
      await ensure()
      const database = db()
      const q = quote(database)
      const result = await database.rawQuery(compile(database, `select count(*) as ${q('total')} from ${q(jobsTable)} where ${q('queue')} = ?`), [queue])
      return Number(result.rows[0]?.total ?? 0)
    },

    async stats(queue, now): Promise<QueueStats> {
      await ensure()
      const database = db()
      const q = quote(database)
      const expiredBefore = now - visibilityMs
      const filter = queue === undefined ? '' : ` where ${q('queue')} = ?`
      const jobsResult = await database.rawQuery(
        compile(
          database,
          `select coalesce(sum(case when (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) and ${q('available_at')} <= ? then 1 else 0 end), 0) as ${q('waiting')}, coalesce(sum(case when (${q('reserved_at')} is null or ${q('reserved_at')} <= ?) and ${q('available_at')} > ? then 1 else 0 end), 0) as ${q('delayed')}, coalesce(sum(case when ${q('reserved_at')} is not null and ${q('reserved_at')} > ? then 1 else 0 end), 0) as ${q('running')} from ${q(jobsTable)}${filter}`,
        ),
        queue === undefined ? [expiredBefore, now, expiredBefore, now, expiredBefore] : [expiredBefore, now, expiredBefore, now, expiredBefore, queue],
      )
      const failedResult = await database.rawQuery(
        compile(database, `select count(*) as ${q('total')} from ${q(failedTable)}${filter}`),
        queue === undefined ? [] : [queue],
      )
      const row = jobsResult.rows[0]
      return {
        waiting: Number(row?.waiting ?? 0),
        delayed: Number(row?.delayed ?? 0),
        running: Number(row?.running ?? 0),
        failed: Number(failedResult.rows[0]?.total ?? 0),
      }
    },

    async cancel(id, now) {
      const numericId = typeof id === 'number' ? id : Number(id)
      if (!Number.isSafeInteger(numericId) || numericId <= 0) return false
      await ensure()
      const database = db()
      const q = quote(database)
      const result = await database.rawQuery(
        compile(database, `delete from ${q(jobsTable)} where ${q('id')} = ? and (${q('reserved_at')} is null or ${q('reserved_at')} <= ?)`),
        [numericId, now - visibilityMs],
      )
      return result.rowCount > 0
    },
  }
}
