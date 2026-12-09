/**
 * Tracked exports. `request()` writes an `export_runs` row and dispatches a job; the job streams the query's
 * rows through a writer into a temporary file (constant memory), uploads it with `disk.putFile` (or a stream
 * to `disk.put`), and marks the run done. ANY error — query, writer, upload — marks it failed; a run whose
 * worker died is failed by `sweepStale()`. A run is therefore always done, failed or expired in the end.
 *
 * - One run per export key and user at a time: the `active_key` column holds `<key>\u0000<user>` while the run
 *   is queued or running and is unique, so a second request fails with FCT_E126 in every process.
 * - Liveness is time-based: a running export writes `heartbeat_at` every `heartbeatMs` whatever its row rate,
 *   and the sweeper fails only runs whose heartbeat is older than `staleMs`.
 * - Ownership: every read takes `{ user }` and filters by `user_id`; another user's run is "not found".
 *   `findAny()` is the one unchecked read, for admin tools.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from '@factoria-js/support/fs'
import { mkdtemp, rm, stat } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { EventEmitter, FactoriaError, StallWatchdog, currentActor, isFactoriaError } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'
import type { Database, DbValue, QueryBuilder, Row } from '@factoria-js/database'
import type { Job, Queue } from '@factoria-js/queue'
import { defineJob } from '@factoria-js/queue'
import type { Disk } from '@factoria-js/storage'
import type { ExportColumn, ExportContext, ExportDefinition, ExportInput, ExportPart, ExportProgress, ExportRun, ExportSheetDefinition, ExportStatus, ExportWriter, ReportClient } from './contracts.ts'
import { isUniqueViolation, parseWith, serialize } from './util.ts'
import { csvWriter, getSplitConfig, ndjsonWriter } from './writers.ts'
import type { SplitConfig } from './writers.ts'

export const EXPORT_RUNS_TABLE = 'export_runs'
const DAY_MS = 24 * 60 * 60 * 1000
/** Largest `params` JSON a request may store. */
const MAX_PARAMS_BYTES = 64 * 1024
/** Largest `meta` JSON `ctx.meta()` may store. */
const MAX_META_BYTES = 64 * 1024
/** Download links: default lifetime and the hard cap. */
const DEFAULT_URL_SECONDS = 15 * 60
const MAX_URL_SECONDS = 7 * 24 * 60 * 60
/** How long expired and failed run rows stay before `pruneExpired()` deletes them. */
const ROW_GRACE_MS = 30 * DAY_MS

export function defineExport<P>(input: ExportInput<P>): ExportDefinition<P> {
  if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(input.name)) throw new FactoriaError('FCT_E082', `Export name "${input.name}" must be 1–120 letters, digits, _ . : -.`)
  // Params come from a request and reach `query()`: a schema is required, so they are always validated.
  if (input.params === undefined || typeof input.params !== 'object' || input.params === null || !('~standard' in input.params)) {
    throw new FactoriaError('FCT_E082', `Export "${input.name}" needs a params schema (Standard Schema), e.g. schema.object({}) when it takes none.`)
  }
  const writer = input.format === undefined || input.format === 'csv' ? csvWriter() : input.format === 'ndjson' ? ndjsonWriter() : input.format
  if (input.sheets !== undefined) {
    if (input.columns !== undefined || input.query !== undefined) throw new FactoriaError('FCT_E082', `Export "${input.name}" takes either sheets or columns and query, not both.`)
    if (input.sheets.length === 0) throw new FactoriaError('FCT_E082', `Export "${input.name}" needs at least one sheet.`)
    // Only a writer that owns its file can switch sheets: csv and ndjson are a single stream of rows.
    if (writer.open === undefined) throw new FactoriaError('FCT_E082', `Export "${input.name}": format does not support sheets; use xlsxWriter().`)
    const sheets = input.sheets.map((sheet): ExportSheetDefinition<P> => ({ name: sheet.name, columns: columnsOf(input.name, sheet.columns), query: sheet.query }))
    return Object.freeze({ kind: 'export' as const, name: input.name, columns: [], sheets, writer, params: input.params, retainMs: input.retainMs ?? DAY_MS, visibility: input.visibility })
  }
  const query = input.query
  if (input.columns === undefined || query === undefined) throw new FactoriaError('FCT_E082', `Export "${input.name}" needs columns and query, or sheets.`)
  const columns = columnsOf(input.name, input.columns)
  return Object.freeze({ kind: 'export' as const, name: input.name, columns, query, writer, params: input.params, retainMs: input.retainMs ?? DAY_MS, visibility: input.visibility })
}

function columnsOf(name: string, input: readonly (ExportColumn | string)[]): ExportColumn[] {
  const columns = input.map((column): ExportColumn => (typeof column === 'string' ? { key: column } : column))
  if (columns.length === 0) throw new FactoriaError('FCT_E082', `Export "${name}" needs at least one column.`)
  return columns
}

/** DDL for `export_runs` through the schema builder, so every engine gets its own types. */
function planExportTable(db: Database, table: string): void {
  db.schema
    .createTable(table, (t) => {
      t.string('id', 36).primary()
      t.string('export_key', 120)
      t.string('user_id', 191)
      // `<key>\0<user>` while queued/running, else null: the unique index is the one-run-at-a-time lock.
      t.string('active_key', 320).nullable().unique()
      t.string('params_hash', 64)
      // json is a large type on every engine (MySQL json up to 1 GB, PostgreSQL jsonb, SQLite text).
      t.json('params')
      t.string('status', 16)
      t.bigInteger('row_count').default(0)
      t.bigInteger('byte_count').default(0)
      t.string('path', 500).nullable()
      t.text('error').nullable()
      t.integer('attempts').default(0)
      t.string('disk', 64)
      t.timestamptz('started_at').nullable()
      t.timestamptz('finished_at').nullable()
      t.timestamptz('heartbeat_at').nullable()
      t.timestamptz('expires_at').nullable()
      t.timestamptz('created_at')
    })
    .createIndex(table, ['status', 'heartbeat_at'], { name: `${table}_status_heartbeat` })
    .createIndex(table, ['status', 'expires_at'], { name: `${table}_status_expires` })
    .createIndex(table, ['user_id', 'created_at'], { name: `${table}_user_created` })
}

/** Creates `export_runs` when missing (deploy scripts, tests). Use `reportsMigration()` in an app. */
export async function createExportTables(db: Database, table: string = EXPORT_RUNS_TABLE): Promise<void> {
  if (await db.schema.hasTable(table)) return
  const before = db.schema.toSQL().length
  planExportTable(db, table)
  // A new table gets the stage/meta and idempotency columns too, so it matches an app that ran all migrations.
  planStageColumns(db, table)
  planIdempotencyColumns(db, table)
  try {
    for (const statement of db.schema.toSQL().slice(before)) await db.rawQuery(statement)
  } catch (error) {
    if (!(await db.schema.hasTable(table))) throw error
  }
}

/** Adds the nullable `stage` and `meta` columns of tracked runs (see `reportsStageMigration()`). */
function planStageColumns(db: Database, table: string): void {
  db.schema.addColumn(table, (t) => {
    t.string('stage', 120).nullable()
    t.json('meta').nullable()
  })
}

/** Adds the nullable `idempotency_key` column and unique `(user_id, idempotency_key)` index (see `reportsIdempotencyMigration()`). */
function planIdempotencyColumns(db: Database, table: string): void {
  db.schema
    .addColumn(table, (t) => {
      t.string('idempotency_key', 255).nullable()
    })
    .createIndex(table, ['user_id', 'idempotency_key'], { unique: true, name: `${table}_user_idempotency_unique` })
}

export { planIdempotencyColumns, planStageColumns }

export { planExportTable }

function hashParams(json: string): string {
  return createHash('sha256').update(json).digest('hex')
}

function activeKey(key: string, user: string): string {
  return `${key}\u0000${user}`
}

function badParams(detail: string): FactoriaError {
  return new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: '#/params', detail }] })
}

/** The validated params as stored JSON: a plain object of JSON values, no prototype keys, at most 64 KB. */
function paramsJson(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw badParams('params must be a plain object')
  }
  const json = JSON.stringify(value, (key, item: unknown) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw badParams(`"${key}" is not allowed in params`)
    return serialize(item)
  })
  if (Buffer.byteLength(json) > MAX_PARAMS_BYTES) throw badParams(`params are larger than ${MAX_PARAMS_BYTES} bytes`)
  return json
}

function toInstant(value: DbValue | undefined): Temporal.Instant | null {
  if (value === null || value === undefined) return null
  if (value instanceof Temporal.Instant) return value
  if (typeof value === 'string') return Temporal.Instant.from(value.includes('T') || value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`)
  return null
}

export function toRun(row: Row): ExportRun {
  const meta = row.meta === undefined ? undefined : parseMeta(row.meta)
  return {
    id: String(row.id),
    key: String(row.export_key),
    user: String(row.user_id),
    paramsHash: String(row.params_hash),
    status: String(row.status) as ExportStatus,
    rows: Number(row.row_count ?? 0),
    bytes: Number(row.byte_count ?? 0),
    path: row.path === null || row.path === undefined ? null : String(row.path),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    attempts: Number(row.attempts ?? 0),
    startedAt: toInstant(row.started_at),
    finishedAt: toInstant(row.finished_at),
    heartbeatAt: toInstant(row.heartbeat_at),
    expiresAt: toInstant(row.expires_at),
    createdAt: toInstant(row.created_at) ?? Temporal.Instant.fromEpochMilliseconds(0),
    // Only present when the columns exist: a table without them yields undefined, not a stage of "undefined".
    ...(row.stage === undefined ? {} : { stage: row.stage === null ? null : String(row.stage) }),
    ...(meta === undefined ? {} : { meta, errorCode: errorCodeOf(meta) }),
    ...(row.idempotency_key === undefined ? {} : { idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key) }),
  }
}

/** The stored meta JSON as an object; a driver that already decoded it passes the object through. */
function parseMeta(value: DbValue): Readonly<Record<string, unknown>> | null {
  if (value === null) return null
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Readonly<Record<string, unknown>>) : null
}

/** The error code `fail()` recorded in meta.error, or null. */
function errorCodeOf(meta: Readonly<Record<string, unknown>> | null): string | null {
  const error = meta?.error
  if (typeof error !== 'object' || error === null) return null
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : null
}

function notFound(runId: string): FactoriaError {
  return new FactoriaError('FCT_E073', `Export run ${runId} was not found.`, { expose: true })
}

declare module '@factoria-js/core' {
  interface Events {
    /** Progress of a tracked export (`@factoria-js/reports`): status changes and every `progressEvery` rows. */
    'reports.export.progress': ExportProgress
  }
}

export interface ExportsOptions {
  readonly database: () => Database
  readonly queue: Queue
  /** Disks results may be written to, by name. `request(…, { disk })` picks one; default the first. */
  readonly disks: Readonly<Record<string, Disk>>
  /** Progress events go here (`reports.export.progress`). Default: a private emitter (`exports.events`). */
  readonly events?: EventEmitter
  readonly logger?: Logger
  readonly table?: string
  /** Emit progress (and record row counts) every this many rows. Default 1000. */
  readonly progressEvery?: number
  /** A running export writes `heartbeat_at` this often, whatever its row rate. Default 15 s. */
  readonly heartbeatMs?: number
  /** A queued or running run whose heartbeat is older than this is failed by the sweeper. Default 10 min; must exceed 2 × heartbeatMs. */
  readonly staleMs?: number
  /** Directory for temporary files. Default the OS temp directory. */
  readonly tmpDir?: string
  /** Queue the export job runs on. Default `exports`. */
  readonly queueName?: string
  /**
   * Aborts a run whose rows stop moving for this many ms: the query and the writer are cancelled and the run fails
   * with FCT_E138. Off by default.
   */
  readonly stallMs?: number
  /** Aborts a whole run after this many ms and fails it. Off by default. */
  readonly timeoutMs?: number
}

/** Who is asking: every read of a run is checked against the run's user. */
export interface RunOwner {
  readonly user: string | number
}

export interface RequestExportOptions extends RunOwner {
  /** Disk name from `ExportsOptions.disks`. */
  readonly disk?: string
  /**
   * What to do when the same user already runs this export. `'error'` (default) throws FCT_E126. `'attach'` returns
   * that run when its params are identical; different params still throw FCT_E126.
   */
  readonly onActive?: 'error' | 'attach'
  /**
   * Persistent idempotency key scoped per `(owner, idempotencyKey)`. Kept after the run finishes, so a retried
   * request with the same key returns the existing run (in any status) instead of starting a new one. Needs
   * `reportsIdempotencyMigration()`.
   */
  readonly idempotencyKey?: string
  /**
   * Reuse the most recent `done` run of the same export key, user, and params when it finished within this many ms.
   */
  readonly reuseDoneMs?: number
  /**
   * Wait up to this many ms for the run to reach a terminal status; returns the finished run if it completes in time,
   * otherwise returns the queued/running run so the caller can reply 202.
   */
  readonly waitMs?: number
}

export interface DownloadOptions extends RunOwner {
  /** Link lifetime. Default 15 min; above 7 days is refused (FCT_E042); never past the run's `expires_at`. */
  readonly expiresInSeconds?: number
  /** 1-based part number for split exports (`splitWriter()`). Default 1 (`run.path`). */
  readonly part?: number
}

/** Options for {@link Exports.wait}. */
export interface WaitExportOptions {
  /** Reject with FCT_E143 if the run does not reach a terminal status within this many ms. */
  readonly timeoutMs?: number
  /** How often to poll the run row when no local progress event arrives, in ms. Default 500. */
  readonly pollMs?: number
  /** Aborts waiting early; rejects with `signal.reason`. */
  readonly signal?: AbortSignal
}

export interface ExportEventsOptions extends RunOwner {
  /** How often the run row is polled when no local event arrives (worker in another process). Default 2 s. */
  readonly pollMs?: number
  /** The stream ends with FCT_E073 when the run is not terminal by then. Default 1 h. */
  readonly timeoutMs?: number
}

export interface Exports {
  /** Registers the export and its job; call once per definition (at boot) so workers can resolve it. */
  register(...definitions: readonly ExportDefinition<never>[]): void
  /** Starts a run; FCT_E126 (409) while the same export runs for the same user. */
  request<P>(definition: ExportDefinition<P>, params: unknown, options: RequestExportOptions): Promise<ExportRun>
  /** The caller's run; another user's run is `undefined`, exactly like a missing one. */
  find(runId: string, owner: RunOwner): Promise<ExportRun | undefined>
  /** Admin escape: any user's run, unchecked. Never call it with a run id from a request without your own authorization. */
  findAny(runId: string): Promise<ExportRun | undefined>
  /** The caller's runs, newest first (at most `limit`, default 50). */
  list(owner: RunOwner & { readonly limit?: number }): Promise<readonly ExportRun[]>
  /** A signed temporary URL of the caller's finished run (FCT_E073 when not found, not the caller's, or not done). */
  downloadUrl(runId: string, options: DownloadOptions): Promise<string>
  /**
   * Resolves with the caller's run once it reaches a terminal status (`done`, `failed`, or `expired`).
   * Rejects with FCT_E143 on `timeoutMs`, FCT_E073 when missing or owned by another user, or `signal.reason` on abort.
   */
  wait(runId: string, owner: RunOwner, options?: WaitExportOptions): Promise<ExportRun>
  /** Fails queued/running runs whose heartbeat is older than `staleMs`. Returns how many. */
  sweepStale(now?: Temporal.Instant): Promise<number>
  /**
   * Marks runs past `expires_at` expired and deletes their files; deletes expired and failed run rows older than
   * `graceMs` (default 30 days). Returns how many runs expired in this call.
   */
  pruneExpired(now?: Temporal.Instant, options?: { readonly graceMs?: number }): Promise<number>
  /** The emitter progress goes to. */
  readonly events: EventEmitter
  /** The job the queue runs (register it with a worker's queue too). */
  readonly job: Job<ExportJobPayload>
}

export interface ExportJobPayload {
  readonly runId: string
}

export function createExports(options: ExportsOptions): Exports {
  const table = options.table ?? EXPORT_RUNS_TABLE
  const progressEvery = options.progressEvery ?? 1000
  const heartbeatMs = options.heartbeatMs ?? 15_000
  const staleMs = options.staleMs ?? 10 * 60 * 1000
  if (!Number.isFinite(heartbeatMs) || heartbeatMs < 10) throw new FactoriaError('FCT_E082', 'createExports(): heartbeatMs must be at least 10 ms.')
  if (staleMs < 2 * heartbeatMs) throw new FactoriaError('FCT_E082', `createExports(): staleMs (${staleMs}) must be at least twice heartbeatMs (${heartbeatMs}), or live runs would be swept.`)
  if (options.stallMs !== undefined && (!Number.isFinite(options.stallMs) || options.stallMs <= 0)) throw new FactoriaError('FCT_E082', 'createExports(): stallMs must be a positive number of ms.')
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) throw new FactoriaError('FCT_E082', 'createExports(): timeoutMs must be a positive number of ms.')
  const events = options.events ?? new EventEmitter()
  const definitions = new Map<string, ExportDefinition<never>>()
  const diskNames = Object.keys(options.disks)
  if (diskNames.length === 0) throw new FactoriaError('FCT_E082', 'createExports() needs at least one disk.')

  const db = (): Database => options.database()
  const runs = () => db().from(table)
  const owned = (runId: string, owner: RunOwner) => runs().where('id', runId).where('user_id', String(owner.user))
  const diskOf = (name: DbValue | undefined): Disk | undefined => (typeof name === 'string' && Object.hasOwn(options.disks, name) ? options.disks[name] : undefined)

  // Apps that have not run reportsStageMigration() still export. The columns are checked once per manager; when they
  // are missing, stage() and meta() become no-ops and one warning names the migration.
  let stageSupported: boolean | undefined
  let warned = false
  const warnMissingStage = (): void => {
    if (warned) return
    warned = true
    options.logger?.warn({ table }, `Table "${table}" has no stage and meta columns. Run reportsStageMigration() to record them; exports continue without.`)
  }
  const stageAvailable = async (): Promise<boolean> => {
    if (stageSupported !== undefined) return stageSupported
    const names = (await db().schema.columns(table).catch(() => undefined))?.map((column) => column.name)
    stageSupported = names === undefined || (names.includes('stage') && names.includes('meta'))
    if (!stageSupported) warnMissingStage()
    return stageSupported
  }
  let idempotencySupported: boolean | undefined
  const assertIdempotencyAvailable = async (): Promise<void> => {
    if (idempotencySupported === true) return
    const names = (await db().schema.columns(table).catch(() => undefined))?.map((column) => column.name)
    idempotencySupported = names === undefined || names.includes('idempotency_key')
    if (!idempotencySupported) {
      throw new FactoriaError('FCT_E082', `Table "${table}" has no idempotency_key column. Run reportsIdempotencyMigration() to use idempotencyKey.`)
    }
  }

  /** One UPDATE of the run's stage or meta. A missing column (detection was unavailable) is the no-op case. */
  const writeStageColumn = async (runId: string, patch: Record<string, DbValue>): Promise<void> => {
    if (!(await stageAvailable())) return
    try {
      await runs().where('id', runId).update(patch)
    } catch (error) {
      if (!(await db().schema.columns(table).then((columns) => columns.some((column) => column.name === 'stage')).catch(() => true))) {
        stageSupported = false
        warnMissingStage()
        return
      }
      throw error
    }
  }
  const writeStage = (runId: string, text: string): Promise<void> => writeStageColumn(runId, { stage: text.slice(0, 120) })
  const writeMeta = async (runId: string, value: Readonly<Record<string, unknown>>): Promise<void> => {
    const json = JSON.stringify(value, (_key, item: unknown) => serialize(item))
    if (Buffer.byteLength(json) > MAX_META_BYTES) throw new FactoriaError('FCT_E082', `Export run meta is larger than ${MAX_META_BYTES} bytes.`)
    await writeStageColumn(runId, { meta: json })
  }

  const emit = async (progress: ExportProgress): Promise<void> => {
    try {
      await events.emit('reports.export.progress', progress)
    } catch (error) {
      // A listener (an SSE client gone away) never fails the export.
      options.logger?.warn({ err: error, runId: progress.runId }, 'An export progress listener failed.')
    }
  }

  /** Ends a run: the only place a run leaves queued/running, so the active_key lock is always released. Returns whether it changed. */
  const finish = async (runId: string, status: 'done' | 'failed', patch: Record<string, DbValue>): Promise<boolean> => {
    const now = Temporal.Now.instant()
    return (await runs().where('id', runId).whereIn('status', ['queued', 'running']).update({ ...patch, status, active_key: null, finished_at: now, heartbeat_at: now })) === 1
  }

  const fail = async (runId: string, error: unknown): Promise<void> => {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000)
    try {
      await finish(runId, 'failed', { error: message })
    } catch (cause) {
      // Recording the failure failed too (database down): the sweeper fails the run once it is stale.
      options.logger?.error({ err: cause, runId }, 'Could not mark an export run failed; the stale sweeper will.')
    }
    const row = await runs().where('id', runId).first().catch(() => undefined)
    if (row !== undefined) {
      // The code goes to meta.error only when the stage columns exist (row.meta is then defined); `error` keeps the message.
      if (error instanceof FactoriaError && row.meta !== undefined) {
        const existing = parseMeta(row.meta) ?? {}
        await writeMeta(runId, { ...existing, error: { code: error.code } }).catch((cause: unknown) => options.logger?.warn({ err: cause, runId }, 'Could not record the error code of an export run.'))
      }
      const run = toRun(row)
      await emit({ runId, key: run.key, user: run.user, status: run.status, rows: run.rows, bytes: run.bytes, error: message })
    }
  }

  const execute = async (runId: string): Promise<void> => {
    const startedAt = Temporal.Now.instant()
    const claimed = await runs().where('id', runId).where('status', 'queued').update({ status: 'running', started_at: startedAt, heartbeat_at: startedAt })
    if (claimed === 0) {
      // Already running (a redelivered job), finished, or failed by the sweeper: never run twice.
      return
    }
    const row = await runs().where('id', runId).firstOrFail()
    await runs().where('id', runId).update({ attempts: Number(row.attempts ?? 0) + 1 })
    const run = toRun(row)
    const definition = definitions.get(run.key)
    if (definition === undefined) throw new FactoriaError('FCT_E082', `Export "${run.key}" is not registered in this process.`)
    const disk = diskOf(row.disk)
    if (disk === undefined) throw new FactoriaError('FCT_E082', `Disk "${String(row.disk)}" of export run ${runId} is not configured.`)
    const params = JSON.parse(String(row.params)) as never
    const context: ExportContext = {
      runId,
      user: run.user,
      actor: currentActor(),
      db: db() as ReportClient,
      stage: (text) => writeStage(runId, text),
      meta: (value) => writeMeta(runId, value),
    }
    await emit({ runId, key: run.key, user: run.user, status: 'running', rows: 0, bytes: 0 })

    const directory = await mkdtemp(join(options.tmpDir ?? tmpdir(), 'fct-export-'))
    const file = join(directory, `export.${definition.writer.extension}`)
    // Liveness and progress go to the row in the background, never awaited inside the row loop: on SQLite a
    // stream holds the connection until it ends, so an awaited UPDATE there would wait forever. The heartbeat
    // is a timer, so a slow query or a slow row source still shows the run is alive. One write at a time.
    let latest: { readonly rows: number; readonly bytes: number } | undefined
    let writing: Promise<void> | undefined
    let lost = false
    const persist = (): void => {
      if (writing !== undefined) return
      const next = latest
      latest = undefined
      const patch: Record<string, DbValue> = { heartbeat_at: Temporal.Now.instant(), ...(next === undefined ? {} : { row_count: next.rows, byte_count: next.bytes }) }
      writing = runs()
        .where('id', runId)
        .where('status', 'running')
        .update(patch)
        .then(
          (changed) => {
            // The sweeper (or an operator) ended this run: stop writing output nobody will collect.
            if (changed === 0) lost = true
          },
          (error: unknown) => options.logger?.warn({ err: error, runId }, 'Could not record export progress.'),
        )
        .finally(() => {
          writing = undefined
          if (latest !== undefined) persist()
        })
    }
    const heartbeat = setInterval(persist, heartbeatMs)
    heartbeat.unref()
    // One signal for the run: the run timeout and a stall (no row for `stallMs`) both abort it, and the query and writer see it.
    const runAbort = new AbortController()
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => runAbort.abort(new FactoriaError('FCT_E143', `Export run ${runId} exceeded ${options.timeoutMs} ms.`, { meta: { runId, timeoutMs: options.timeoutMs } })), options.timeoutMs)
    timer?.unref()
    const watchdog = options.stallMs === undefined ? undefined : new StallWatchdog(options.stallMs, runAbort.signal)
    const uploadedPaths: string[] = []
    try {
      const single = definition.query === undefined ? undefined : await definition.query(params, context)
      const sheetRows = (sheet: ExportSheetDefinition<never>): ReturnType<ExportSheetDefinition<never>['query']> => sheet.query(params, context)
      const onProgress = async (count: number, written: number): Promise<void> => {
        if (lost) throw new FactoriaError('FCT_E073', `Export run ${runId} was ended while it was running.`)
        latest = { rows: count, bytes: written }
        persist()
        await emit({ runId, key: run.key, user: run.user, status: 'running', rows: count, bytes: written })
      }
      const signal = watchdog?.signal ?? runAbort.signal
      const touch = (): void => {
        watchdog?.touch('export rows')
      }
      const split = getSplitConfig(definition.writer)
      const baseKey = run.key.replaceAll(/[^A-Za-z0-9_.-]/g, '_')
      const put = { contentType: definition.writer.contentType, ...(definition.visibility === undefined ? {} : { visibility: definition.visibility }), signal: runAbort.signal }

      if (split !== undefined) {
        const result = await writeSplitRows(definition, split, single!, directory, onProgress, progressEvery, signal, touch)
        clearInterval(heartbeat)
        latest = undefined
        await writing
        if (lost) throw new FactoriaError('FCT_E073', `Export run ${runId} was ended while it was running.`)
        if ((await runs().where('id', runId).where('status', 'running').update({ heartbeat_at: Temporal.Now.instant() })) === 0) {
          throw new FactoriaError('FCT_E073', `Export run ${runId} was ended before its upload.`)
        }
        const uploadedParts: ExportPart[] = []
        for (const [index, part] of result.parts.entries()) {
          const partPath = `exports/${baseKey}/${runId}-${String(index + 1).padStart(4, '0')}.${definition.writer.extension}`
          uploadedPaths.push(partPath)
          if (disk.putFile !== undefined) await disk.putFile(partPath, part.file, put)
          else await disk.put(partPath, Readable.toWeb(createReadStream(part.file)) as ReadableStream<Uint8Array>, put)
          uploadedParts.push({ path: partPath, rows: part.rows, bytes: part.bytes, sha256: part.sha256 })
        }
        const currentRow = await runs().where('id', runId).first()
        const existingMeta = currentRow?.meta === undefined ? {} : (parseMeta(currentRow.meta) ?? {})
        await writeMeta(runId, { ...existingMeta, parts: uploadedParts })
        const expiresAt = Temporal.Now.instant().add({ milliseconds: definition.retainMs })
        const primaryPath = uploadedParts[0]?.path ?? null
        if (!(await finish(runId, 'done', { row_count: result.rows, byte_count: result.bytes, path: primaryPath, expires_at: expiresAt, error: null }))) {
          await Promise.all(uploadedPaths.map((p) => disk.delete(p).catch((error: unknown) => options.logger?.warn({ err: error, runId, path: p }, 'Could not delete the file of a swept export.'))))
          uploadedPaths.length = 0
          return
        }
        uploadedPaths.length = 0
        await emit({ runId, key: run.key, user: run.user, status: 'done', rows: result.rows, bytes: result.bytes })
      } else {
        const { rows, bytes } = await writeRows(definition, single, sheetRows, file, onProgress, progressEvery, signal, touch)
        clearInterval(heartbeat)
        latest = undefined
        await writing
        if (lost) throw new FactoriaError('FCT_E073', `Export run ${runId} was ended while it was running.`)
        const path = `exports/${baseKey}/${runId}.${definition.writer.extension}`
        // Claim the upload: only a run that is still running may publish a file.
        if ((await runs().where('id', runId).where('status', 'running').update({ heartbeat_at: Temporal.Now.instant() })) === 0) {
          throw new FactoriaError('FCT_E073', `Export run ${runId} was ended before its upload.`)
        }
        uploadedPaths.push(path)
        if (disk.putFile !== undefined) await disk.putFile(path, file, put)
        else await disk.put(path, Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, put)
        const expiresAt = Temporal.Now.instant().add({ milliseconds: definition.retainMs })
        if (!(await finish(runId, 'done', { row_count: rows, byte_count: bytes, path, expires_at: expiresAt, error: null }))) {
          // Swept during the upload: the run is failed, so its file must not linger unreferenced.
          await disk.delete(path).catch((error: unknown) => options.logger?.warn({ err: error, runId, path }, 'Could not delete the file of a swept export.'))
          uploadedPaths.length = 0
          return
        }
        uploadedPaths.length = 0
        await emit({ runId, key: run.key, user: run.user, status: 'done', rows, bytes })
      }
    } catch (error) {
      // A partial upload of a run that then failed is removed as well.
      await Promise.all(uploadedPaths.map((p) => disk.delete(p).catch(() => undefined)))
      throw error
    } finally {
      clearInterval(heartbeat)
      clearTimeout(timer)
      watchdog?.[Symbol.dispose]()
      await writing
      await rm(directory, { recursive: true, force: true })
    }
  }

  const job = defineJob<ExportJobPayload>({
    name: 'reports.export',
    // One attempt: a failed export is reported to the user, who can request it again. Retrying a
    // half-written export inside the queue would repeat the query and hide the error.
    retries: 0,
    queue: options.queueName ?? 'exports',
    handler: async ({ runId }) => {
      try {
        await execute(runId)
      } catch (error) {
        await fail(runId, error)
        options.logger?.error({ err: error, runId }, 'Export run failed.')
      }
    },
  })
  options.queue.register(job as unknown as Job<never>)

  const exports: Exports = {
    events,
    job,
    register(...list) {
      for (const definition of list) {
        const known = definitions.get(definition.name)
        if (known !== undefined && known !== definition) throw new FactoriaError('FCT_E082', `An export named "${definition.name}" is already registered.`)
        definitions.set(definition.name, definition)
      }
    },

    async request(definition, params, requestOptions) {
      if (!definitions.has(definition.name)) exports.register(definition as unknown as ExportDefinition<never>)
      const user = String(requestOptions.user)
      if (user === '' || user.length > 191) throw new FactoriaError('FCT_E082', 'An export request needs a user id (1–191 characters).')
      const diskName = requestOptions.disk ?? diskNames[0]!
      if (diskOf(diskName) === undefined) throw new FactoriaError('FCT_E082', `Unknown export disk "${diskName}". Configured: ${diskNames.join(', ')}.`)
      const idempotencyKey = requestOptions.idempotencyKey
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > 255)) {
        throw new FactoriaError('FCT_E082', 'Export idempotencyKey must be 1–255 characters.')
      }
      const reuseDoneMs = requestOptions.reuseDoneMs
      if (reuseDoneMs !== undefined && (!Number.isFinite(reuseDoneMs) || reuseDoneMs < 0)) {
        throw new FactoriaError('FCT_E082', 'Export reuseDoneMs must be a non-negative number of ms.')
      }
      const waitMs = requestOptions.waitMs
      if (waitMs !== undefined && (!Number.isFinite(waitMs) || waitMs < 0)) {
        throw new FactoriaError('FCT_E082', 'Export waitMs must be a non-negative number of ms.')
      }
      // The raw input is checked first (prototype keys, size, shape), then the definition's schema.
      paramsJson(params)
      const json = paramsJson(await parseWith(definition.params, params, '#/params'))
      const hash = hashParams(json)
      const now = Temporal.Now.instant()

      const maybeWait = async (run: ExportRun): Promise<ExportRun> => {
        if (waitMs === undefined || waitMs === 0 || TERMINAL.has(run.status)) return run
        try {
          return await exports.wait(run.id, { user }, { timeoutMs: waitMs })
        } catch (error) {
          if (isFactoriaError(error) && error.code === 'FCT_E143') {
            return (await exports.find(run.id, { user })) ?? run
          }
          throw error
        }
      }

      if (idempotencyKey !== undefined) {
        await assertIdempotencyAvailable()
        const existing = await runs().where('user_id', user).where('idempotency_key', idempotencyKey).first()
        if (existing !== undefined) return maybeWait(toRun(existing))
      }

      if (reuseDoneMs !== undefined && reuseDoneMs > 0) {
        const cutoff = now.subtract({ milliseconds: Math.trunc(reuseDoneMs) })
        const reused = await runs()
          .where('export_key', definition.name)
          .where('user_id', user)
          .where('params_hash', hash)
          .where('status', 'done')
          .where('finished_at', '>=', cutoff)
          .orderBy('finished_at', 'desc')
          .orderBy('created_at', 'desc')
          .first()
        if (reused !== undefined) return toRun(reused)
      }

      const id = randomUUID()
      try {
        await runs().insert({
          id,
          export_key: definition.name,
          user_id: user,
          active_key: activeKey(definition.name, user),
          params_hash: hash,
          params: json,
          status: 'queued',
          row_count: 0,
          byte_count: 0,
          attempts: 0,
          disk: diskName,
          created_at: now,
          heartbeat_at: now,
          ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
        })
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        if (idempotencyKey !== undefined) {
          const existing = await runs().where('user_id', user).where('idempotency_key', idempotencyKey).first()
          if (existing !== undefined) return maybeWait(toRun(existing))
        }
        // With `attach`, the user's active run of this export is returned when its params are identical.
        if (requestOptions.onActive === 'attach') {
          const active = await runs().where('active_key', activeKey(definition.name, user)).first()
          if (active !== undefined && String(active.params_hash) === hash) return maybeWait(toRun(active))
        }
        // The running run belongs to this user, but its id is not echoed: errors end up in logs and clients.
        throw new FactoriaError('FCT_E126', `Export "${definition.name}" is already running for this user.`, { expose: true, cause: error, meta: { export: definition.name } })
      }
      await emit({ runId: id, key: definition.name, user, status: 'queued', rows: 0, bytes: 0 })
      try {
        await options.queue.dispatch(job, { runId: id })
      } catch (error) {
        // The sync driver runs the job inline and the handler never throws; an error here means the job
        // could not be stored at all, so the run must not stay queued.
        await fail(id, error)
        throw error
      }
      return maybeWait(toRun(await runs().where('id', id).firstOrFail()))
    },

    async find(runId, owner) {
      const row = await owned(runId, owner).first()
      return row === undefined ? undefined : toRun(row)
    },

    async findAny(runId) {
      const row = await runs().where('id', runId).first()
      return row === undefined ? undefined : toRun(row)
    },

    async list(owner) {
      const limit = Math.min(Math.max(Math.trunc(owner.limit ?? 50), 1), 500)
      return (await runs().where('user_id', String(owner.user)).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).get()).map(toRun)
    },

    async downloadUrl(runId, downloadOptions) {
      const asked = downloadOptions.expiresInSeconds ?? DEFAULT_URL_SECONDS
      if (!Number.isInteger(asked) || asked < 1 || asked > MAX_URL_SECONDS) {
        throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: '#/expiresInSeconds', detail: `must be 1–${MAX_URL_SECONDS} seconds` }] })
      }
      if (downloadOptions.part !== undefined && (!Number.isInteger(downloadOptions.part) || downloadOptions.part < 1)) {
        throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: '#/part', detail: 'must be a positive integer' }] })
      }
      const row = await owned(runId, downloadOptions).first()
      if (row === undefined || row.status !== 'done' || row.path === null) throw notFound(runId)
      let targetPath = String(row.path)
      if (downloadOptions.part !== undefined) {
        const meta = row.meta === undefined ? null : parseMeta(row.meta)
        const parts = Array.isArray(meta?.parts) ? (meta.parts as readonly { readonly path?: unknown }[]) : undefined
        if (parts !== undefined) {
          const entry = parts[downloadOptions.part - 1]
          if (typeof entry?.path !== 'string') throw notFound(runId)
          targetPath = entry.path
        } else if (downloadOptions.part !== 1) {
          throw notFound(runId)
        }
      }
      const expiresAt = toInstant(row.expires_at)
      const left = expiresAt === null ? asked : Math.floor((expiresAt.epochMilliseconds - Date.now()) / 1000)
      if (left < 1) throw notFound(runId)
      const disk = diskOf(row.disk)
      if (disk === undefined) throw new FactoriaError('FCT_E082', `Disk "${String(row.disk)}" is not configured.`)
      return disk.temporaryUrl(targetPath, Math.min(asked, left))
    },

    async wait(runId, owner, waitOptions = {}) {
      const rawPoll = waitOptions.pollMs ?? 500
      if (!Number.isFinite(rawPoll) || rawPoll <= 0) {
        throw new FactoriaError('FCT_E082', 'exports.wait(): pollMs must be a positive number of ms.')
      }
      const pollMs = Math.max(10, rawPoll)
      const timeoutMs = waitOptions.timeoutMs
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
        throw new FactoriaError('FCT_E082', 'exports.wait(): timeoutMs must be a non-negative number of ms.')
      }
      const signal = waitOptions.signal
      signal?.throwIfAborted()

      let terminalSeen = false
      let wake: (() => void) | undefined
      const unsubscribe = events.on('reports.export.progress', (progress) => {
        if (progress.runId === runId && TERMINAL.has(progress.status)) {
          terminalSeen = true
          wake?.()
        }
      })
      const onAbort = (): void => wake?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
      try {
        for (;;) {
          signal?.throwIfAborted()
          const current = await exports.find(runId, owner)
          if (current === undefined) throw notFound(runId)
          if (TERMINAL.has(current.status)) return current
          if (terminalSeen) {
            terminalSeen = false
            continue
          }
          const remaining = deadline === undefined ? pollMs : deadline - Date.now()
          if (remaining <= 0) {
            throw new FactoriaError('FCT_E143', `Export run ${runId} did not finish within ${timeoutMs} ms.`, {
              expose: true,
              meta: { runId, timeoutMs },
            })
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wake = undefined
              resolve()
            }, Math.min(pollMs, remaining))
            wake = () => {
              clearTimeout(timer)
              wake = undefined
              resolve()
            }
          })
        }
      } finally {
        unsubscribe()
        signal?.removeEventListener('abort', onAbort)
      }
    },

    async sweepStale(now = Temporal.Now.instant()) {
      const cutoff = now.subtract({ milliseconds: staleMs })
      const stale = await runs().whereIn('status', ['queued', 'running']).where('heartbeat_at', '<', cutoff).get()
      let swept = 0
      for (const row of stale) {
        // One conditional update per run: a heartbeat that landed since the read keeps the run alive.
        const changed = await runs().where('id', row.id as DbValue).whereIn('status', ['queued', 'running']).where('heartbeat_at', '<', cutoff).update({
          status: 'failed',
          active_key: null,
          error: `No heartbeat for ${Math.round(staleMs / 1000)} s: the worker stopped or the job was lost.`,
          finished_at: now,
        })
        if (changed > 0) {
          swept++
          const run = toRun({ ...row, status: 'failed' })
          await emit({ runId: run.id, key: run.key, user: run.user, status: 'failed', rows: run.rows, bytes: run.bytes, error: 'stale' })
        }
      }
      return swept
    },

    async pruneExpired(now = Temporal.Now.instant(), pruneOptions = {}) {
      const expired = await runs().where('status', 'done').where('expires_at', '<', now).get()
      let pruned = 0
      for (const row of expired) {
        const disk = diskOf(row.disk)
        if (disk !== undefined) {
          const paths = new Set<string>()
          if (row.path !== null) paths.add(String(row.path))
          const meta = row.meta === undefined ? null : parseMeta(row.meta)
          if (Array.isArray(meta?.parts)) {
            for (const part of meta.parts) {
              if (typeof part === 'object' && part !== null && typeof (part as { path?: unknown }).path === 'string') {
                paths.add((part as { path: string }).path)
              }
            }
          }
          for (const p of paths) await disk.delete(p)
        }
        pruned += await runs().where('id', row.id as DbValue).where('status', 'done').update({ status: 'expired', path: null, finished_at: row.finished_at ?? now })
      }
      // Rows of expired and failed runs are deleted after the grace period, so the table does not grow forever.
      const graceCutoff = now.subtract({ milliseconds: pruneOptions.graceMs ?? ROW_GRACE_MS })
      await runs().whereIn('status', ['expired', 'failed']).where('finished_at', '<', graceCutoff).delete()
      await runs().where('status', 'expired').where('expires_at', '<', graceCutoff).delete()
      return pruned
    },
  }
  return exports
}

/** Streams `source` through the writer into `file`, honouring backpressure. */
type ExportSource = QueryBuilder | AsyncIterable<Row> | Iterable<Row>

function valuesOf(row: Row, sheetColumns: readonly ExportColumn[]): unknown[] {
  return sheetColumns.map((column) => (column.format === undefined ? row[column.key] : column.format(row[column.key], row)))
}

/**
 * Streams the rows into `file`. A single-sheet export passes its already-resolved `source`; a multi-sheet export passes
 * `sheetSource`, which runs each sheet's query with the run's context, in order, after the sink has switched to it.
 */
async function writeRows(definition: ExportDefinition<never>, source: ExportSource | undefined, sheetSource: (sheet: ExportSheetDefinition<never>) => Promise<ExportSource>, file: string, onProgress: (rows: number, bytes: number) => Promise<void>, every: number, signal: AbortSignal, touch: () => void): Promise<{ readonly rows: number; readonly bytes: number }> {
  const writer: ExportWriter = definition.writer
  const columns = definition.columns
  if (writer.open !== undefined) {
    // An asynchronous writer owns the file. Its signal aborts when onProgress throws (the run was lost or
    // stopped) or the source fails, so a ZIP-based writer stops at the next row and removes its output.
    const controller = new AbortController()
    const abortWith = (): void => controller.abort(signal.reason)
    signal.addEventListener('abort', abortWith, { once: true })
    const sink = await writer.open(file, definition.sheets === undefined ? columns : [], controller.signal)
    let rows = 0
    try {
      // A single-sheet export has one part; a multi-sheet export writes its sheets in order into the same sink.
      const parts = definition.sheets ?? [undefined]
      for (const part of parts) {
        let rowSource: ExportSource
        let partColumns = columns
        if (part === undefined) {
          rowSource = source!
        } else {
          if (sink.sheet === undefined) throw new FactoriaError('FCT_E082', `Export "${definition.name}": format does not support sheets.`)
          partColumns = part.columns
          await sink.sheet(part.name, part.columns)
          rowSource = await sheetSource(part)
        }
        const iterable: AsyncIterable<Row> = isBuilder(rowSource) ? rowSource.stream({ signal }) : untilAborted(rowSource, signal)
        for await (const row of iterable) {
          signal.throwIfAborted()
          await sink.row(valuesOf(row, partColumns))
          touch()
          rows++
          if (rows % every === 0) await onProgress(rows, (await stat(file).catch(() => ({ size: 0 }))).size)
        }
      }
      await sink.close()
    } catch (error) {
      controller.abort(error)
      // The sink is told to stop; closing an aborted sink rejects, which is expected and not the cause.
      await sink.close().catch(() => undefined)
      throw error
    } finally {
      signal.removeEventListener('abort', abortWith)
    }
    return { rows, bytes: (await stat(file)).size }
  }
  const out = createWriteStream(file)
  let failed: Error | undefined
  out.on('error', (error) => {
    failed = error
  })
  const write = async (chunk: string | Uint8Array | undefined): Promise<void> => {
    if (failed !== undefined) throw failed
    if (chunk === undefined) return
    if (!out.write(chunk)) await Promise.race([once(out, 'drain'), once(out, 'error')])
    if (failed !== undefined) throw failed
  }
  let rows = 0
  try {
    await write(writer.start(columns))
    // A synchronous writer has no sheets (defineExport refuses them), so its single-sheet source is always resolved.
    const rowSource = source!
    const iterable: AsyncIterable<Row> = isBuilder(rowSource) ? rowSource.stream({ signal }) : untilAborted(rowSource, signal)
    for await (const row of iterable) {
      signal.throwIfAborted()
      await write(writer.row(valuesOf(row, columns), columns))
      touch()
      rows++
      if (rows % every === 0) await onProgress(rows, out.bytesWritten + out.writableLength)
    }
    await write(writer.end())
  } finally {
    out.end()
    await once(out, 'close').catch(() => undefined)
  }
  if (failed !== undefined) throw failed
  return { rows, bytes: (await stat(file)).size }
}

interface LocalExportPart {
  readonly file: string
  readonly rows: number
  readonly bytes: number
  readonly sha256: string
}

function toBuffer(chunk: string | Uint8Array): Uint8Array {
  return typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
}

async function writeSplitRows(
  definition: ExportDefinition<never>,
  split: SplitConfig,
  source: ExportSource,
  directory: string,
  onProgress: (rows: number, bytes: number) => Promise<void>,
  every: number,
  signal: AbortSignal,
  touch: () => void,
): Promise<{ readonly rows: number; readonly bytes: number; readonly parts: readonly LocalExportPart[] }> {
  const columns = definition.columns
  const writer = split.writer
  const endChunk = writer.end()
  const endBytes = endChunk === undefined ? 0 : (typeof endChunk === 'string' ? Buffer.byteLength(endChunk) : endChunk.byteLength)

  const parts: LocalExportPart[] = []
  let totalRows = 0
  let closedBytes = 0
  let partNumber = 0
  let out: ReturnType<typeof createWriteStream> | undefined
  let failed: Error | undefined
  let hash = createHash('sha256')
  let partFile = ''
  let partRows = 0
  let partBytes = 0

  const writeChunk = async (chunk: string | Uint8Array | undefined): Promise<void> => {
    if (failed !== undefined) throw failed
    if (chunk === undefined || out === undefined) return
    const buf = toBuffer(chunk)
    if (buf.byteLength === 0) return
    hash.update(buf)
    partBytes += buf.byteLength
    if (!out.write(buf)) {
      await new Promise<void>((resolve, reject) => {
        const stream = out!
        const onDrain = (): void => {
          stream.off('error', onError)
          resolve()
        }
        const onError = (error: Error): void => {
          stream.off('drain', onDrain)
          reject(error)
        }
        stream.once('drain', onDrain)
        stream.once('error', onError)
      })
    }
    if (failed !== undefined) throw failed
  }

  const openPart = async (): Promise<void> => {
    partNumber++
    partFile = join(directory, `part-${String(partNumber).padStart(4, '0')}.${writer.extension}`)
    partRows = 0
    partBytes = 0
    hash = createHash('sha256')
    failed = undefined
    const stream = createWriteStream(partFile)
    stream.on('error', (error) => {
      failed = error
    })
    out = stream
    if (partNumber === 1 || split.repeatHeader) {
      await writeChunk(writer.start(columns))
    }
  }

  const closePart = async (): Promise<void> => {
    if (out === undefined) return
    const stream = out
    try {
      await writeChunk(writer.end())
    } finally {
      out = undefined
      stream.end()
      await once(stream, 'close').catch(() => undefined)
    }
    if (failed !== undefined) throw failed
    const size = (await stat(partFile)).size
    closedBytes += size
    parts.push({ file: partFile, rows: partRows, bytes: size, sha256: hash.digest('hex') })
  }

  try {
    await openPart()
    const iterable: AsyncIterable<Row> = isBuilder(source) ? source.stream({ signal }) : untilAborted(source, signal)
    for await (const row of iterable) {
      signal.throwIfAborted()
      const chunk = writer.row(valuesOf(row, columns), columns)
      const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
      const hitRows = split.maxRows !== undefined && partRows >= split.maxRows
      const hitBytes = split.maxBytes !== undefined && partBytes + chunkBytes + endBytes > split.maxBytes
      if (partRows > 0 && (hitRows || hitBytes)) {
        await closePart()
        await openPart()
      }
      await writeChunk(chunk)
      partRows++
      totalRows++
      touch()
      if (totalRows % every === 0) await onProgress(totalRows, closedBytes + partBytes)
    }
    await closePart()
  } catch (error) {
    if (out !== undefined) {
      const stream = out
      out = undefined
      stream.end()
      await once(stream, 'close').catch(() => undefined)
    }
    throw error
  }
  return { rows: totalRows, bytes: closedBytes, parts }
}

/**
 * Ends iteration with the signal's reason as soon as it aborts, even while a row source is stuck inside `next()`:
 * a stall must end a run whose generator never yields again.
 */
function untilAborted<T>(iterable: AsyncIterable<T> | Iterable<T>, signal: AbortSignal): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      const iterator = (Symbol.asyncIterator in iterable ? iterable[Symbol.asyncIterator]() : iterable[Symbol.iterator]()) as AsyncIterator<T>
      try {
        for (;;) {
          const step = await new Promise<IteratorResult<T>>((resolve, reject) => {
            if (signal.aborted) return reject(signal.reason)
            const onAbort = (): void => reject(signal.reason)
            signal.addEventListener('abort', onAbort, { once: true })
            Promise.resolve(iterator.next()).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
          })
          if (step.done === true) return
          yield step.value
        }
      } finally {
        iterator.return?.().catch(() => undefined)
      }
    },
  }
}

function isBuilder(value: unknown): value is QueryBuilder {
  return typeof value === 'object' && value !== null && typeof (value as QueryBuilder).stream === 'function' && typeof (value as QueryBuilder).toSQL === 'function'
}

const TERMINAL: ReadonlySet<ExportStatus> = new Set(['done', 'failed', 'expired'])

/** What changed between two progress states (row polls send only changes). */
function fingerprint(progress: ExportProgress): string {
  return `${progress.status}:${progress.rows}:${progress.bytes}`
}

function progressOf(run: ExportRun): ExportProgress {
  return { runId: run.id, key: run.key, user: run.user, status: run.status, rows: run.rows, bytes: run.bytes, ...(run.error === null ? {} : { error: run.error }) }
}

/**
 * An SSE source for the caller's run: forwards its progress events and ends after done/failed/expired. Use
 * with `sse(ctx, exportEvents(exports, runId, { user }))` from `@factoria-js/http`.
 *
 * - Owner-checked: another user's run is FCT_E073, like a missing one.
 * - The first event is the current state, so a client that connects late (or reconnects) sees where the run is.
 * - Works when the worker is another process: without a local event for `pollMs`, the run row is read again,
 *   and a changed or terminal state is sent from it.
 * - Ends with FCT_E073 after `timeoutMs` when the run is still not terminal.
 */
export function exportEvents(exports: Exports, runId: string, options: ExportEventsOptions): (context: { readonly signal: AbortSignal }) => AsyncIterable<{ readonly id: string; readonly event: string; readonly data: ExportProgress }> {
  const pollMs = Math.max(10, options.pollMs ?? 2000)
  const timeoutMs = options.timeoutMs ?? 60 * 60 * 1000
  return ({ signal }) => ({
    async *[Symbol.asyncIterator]() {
      const pending: ExportProgress[] = []
      let wake: (() => void) | undefined
      const unsubscribe = exports.events.on('reports.export.progress', (progress) => {
        if (progress.runId !== runId) return
        pending.push(progress)
        wake?.()
      })
      const onAbort = (): void => wake?.()
      signal.addEventListener('abort', onAbort, { once: true })
      const deadline = Date.now() + timeoutMs
      let sequence = 0
      let last: string | undefined
      try {
        const run = await exports.find(runId, options)
        if (run === undefined) throw notFound(runId)
        pending.unshift(progressOf(run))
        while (!signal.aborted) {
          const next = pending.shift()
          if (next === undefined) {
            const remaining = deadline - Date.now()
            if (remaining <= 0) throw new FactoriaError('FCT_E073', `Export run ${runId} did not finish within ${Math.round(timeoutMs / 1000)} s.`, { expose: true })
            let timer: NodeJS.Timeout | undefined
            await new Promise<void>((resolve) => {
              wake = resolve
              timer = setTimeout(resolve, Math.min(pollMs, remaining))
            })
            clearTimeout(timer)
            wake = undefined
            if (pending.length === 0 && !signal.aborted) {
              // No local event: the worker may be another process. The row is the source of truth.
              const current = await exports.find(runId, options)
              if (current === undefined) throw notFound(runId)
              const progress = progressOf(current)
              if (fingerprint(progress) !== last) pending.push(progress)
            }
            continue
          }
          last = fingerprint(next)
          yield { id: `${runId}:${++sequence}`, event: 'progress', data: next }
          if (TERMINAL.has(next.status)) return
        }
      } finally {
        unsubscribe()
        signal.removeEventListener('abort', onAbort)
      }
    },
  })
}
