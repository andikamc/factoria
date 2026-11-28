/**
 * Public contracts of `@factoria-js/reports`. Types only, so other packages can depend on the shapes.
 * Error codes: FCT_E126 export already running (409), FCT_E127 import failed (422),
 * FCT_E128 unknown report field (400), FCT_E129 rollback refused (409).
 */
import type { Actor, StandardSchemaV1 } from '@factoria-js/core'
import type { Database, DbValue, QueryBuilder, Row } from '@factoria-js/database'
import type { ModelCtor, ModelQuery } from '@factoria-js/orm'

/** Where report queries run: the default database, another connection, or a transaction. */
export type ReportClient = Pick<Database, 'from' | 'dialect' | 'query' | 'stream'>

// ─────────────────────────────────────────────────────────────────────────────
// Filters
// ─────────────────────────────────────────────────────────────────────────────

export type FilterOperator = 'eq' | 'in' | 'like' | 'gte' | 'lte' | 'between' | 'null'

/** A query builder or a model query: filters work on both. */
export type Filterable = QueryBuilder | ModelQuery<ModelCtor>

/**
 * One declared filter key.
 * - `'column'` or `{ column, op }`: a condition on a column of the base table (default `eq`).
 * - `{ relation: 'author.company', column, op }`: a condition on a related table, written as `EXISTS (…)`,
 *   so it never joins and never multiplies rows.
 * - a function: full control, gets the parsed value.
 */
export type FilterSpec =
  | string
  | { readonly column: string; readonly op?: FilterOperator; readonly schema?: StandardSchemaV1 }
  | { readonly relation: string; readonly column: string; readonly op?: FilterOperator; readonly schema?: StandardSchemaV1 }
  | { readonly apply: (query: QueryBuilder, value: unknown) => QueryBuilder; readonly schema?: StandardSchemaV1 }

export interface FilterSet {
  readonly kind: 'filters'
  /** Base table the filters apply to. */
  readonly table: string
  readonly primaryKey: string
  /** Declared keys. */
  readonly keys: readonly string[]
}

export interface ApplyFiltersOptions {
  /** `'error'` (default) refuses an undeclared key with FCT_E128; `'ignore'` drops it. */
  readonly unknown?: 'error' | 'ignore'
}

// ─────────────────────────────────────────────────────────────────────────────
// Datatable
// ─────────────────────────────────────────────────────────────────────────────

export interface DatatableColumn {
  /** Column on the base table. Default: the key. */
  readonly column?: string
  /** May the global search match it (`like %value%`)? Default false. */
  readonly searchable?: boolean
  /** May the client order by it? Default false. */
  readonly orderable?: boolean
}

export interface DatatableOptions {
  readonly columns: Readonly<Record<string, DatatableColumn>>
  /** Applied when the request names no order. The primary key is always appended for a stable order. */
  readonly defaultOrder?: readonly (readonly [key: string, direction: 'asc' | 'desc'])[]
  /** Largest page. Default 100. */
  readonly maxLength?: number
  /** Primary key column of the base table. Default `id`. */
  readonly primaryKey?: string
  /**
   * Counts on the base table only (`count(*)` with the filters), not over the joined query. Use with filters
   * declared as relation filters (EXISTS); the base query must not multiply rows. Default false.
   */
  readonly fastCount?: boolean
  /** Selects the page's primary keys first, then the rows `where id in (…)`. Default false. */
  readonly prefetchIds?: boolean
  /** Shapes each row of `data`. Default: the declared columns. */
  readonly map?: (row: Row) => unknown
}

/** The server-side protocol request (DataTables style), parsed from query parameters or a JSON body. */
export interface DatatableRequest {
  readonly draw?: number | string
  readonly start?: number | string
  readonly length?: number | string
  /** The DataTables search object, or the search text as a plain string. */
  readonly search?: string | { readonly value?: string }
  /** `column` is a position, or a declared key when it is a non-integer string. */
  readonly order?: readonly { readonly column: number | string; readonly dir?: string }[]
  /** `data` null or not a string means the declared key at that position. */
  readonly columns?: readonly {
    readonly data?: string | null
    /** Per-column search filter (`columns[i].search.value`). */
    readonly search?: string | { readonly value?: string }
  }[]
}

export interface DatatableResponse<T = unknown> {
  readonly draw: number
  readonly recordsTotal: number
  readonly recordsFiltered: number
  readonly data: readonly T[]
}

// ─────────────────────────────────────────────────────────────────────────────
// Datasets and widgets
// ─────────────────────────────────────────────────────────────────────────────

export type Grain = 'day' | 'week' | 'month' | 'year'
export type Aggregate = 'sum' | 'count' | 'avg' | 'min' | 'max' | 'countDistinct'

export interface DimensionSpec {
  readonly column: string
  /** Allowed date grains. Without it the dimension is grouped as is. */
  readonly grains?: readonly Grain[]
}

/** A measure over one column, or a ratio of two other measures computed after aggregation. */
export type MeasureSpec =
  | { readonly column: string; readonly aggregates: readonly Aggregate[] }
  | { readonly ratio: readonly [numerator: MeasureRef, denominator: MeasureRef] }

export interface MeasureRef {
  readonly key: string
  readonly aggregate: Aggregate
}

export interface DatasetInput<Ctx = unknown> {
  readonly name: string
  /** Base table, or a model (its table, primary key and soft-delete filter are used). */
  readonly table?: string
  readonly model?: ModelCtor
  readonly dimensions: Readonly<Record<string, DimensionSpec>>
  readonly measures: Readonly<Record<string, MeasureSpec>>
  readonly filters?: Readonly<Record<string, FilterSpec>>
  /** Row-level security: always applied, also when the widget names no filter. */
  readonly scope?: (query: QueryBuilder, ctx: Ctx) => QueryBuilder
  /** Largest `limit` a widget may ask for. Default 1000. */
  readonly maxLimit?: number
}

export interface Dataset<Ctx = unknown> {
  readonly kind: 'dataset'
  readonly name: string
  readonly table: string
  readonly primaryKey: string
  readonly softDeletes: string | undefined
  readonly dimensions: Readonly<Record<string, DimensionSpec>>
  readonly measures: Readonly<Record<string, MeasureSpec>>
  readonly filters: FilterSet | undefined
  readonly scope: ((query: QueryBuilder, ctx: Ctx) => QueryBuilder) | undefined
  readonly maxLimit: number
}

export interface WidgetRequest {
  readonly dimensions?: readonly { readonly key: string; readonly grain?: Grain }[]
  readonly measures: readonly MeasureRef[]
  readonly filters?: Readonly<Record<string, unknown>>
  /** Keys are output column names (`month`, `amount_sum`). */
  readonly sort?: readonly { readonly key: string; readonly dir?: 'asc' | 'desc' }[]
  readonly limit?: number
}

export interface WidgetColumn {
  /** Output name: the dimension key, or `<measure>_<aggregate>`. */
  readonly key: string
  readonly kind: 'dimension' | 'measure'
  readonly grain?: Grain
  readonly aggregate?: Aggregate
}

export interface WidgetResult {
  readonly columns: readonly WidgetColumn[]
  readonly rows: readonly Readonly<Record<string, DbValue>>[]
}

export interface ChartSeries {
  readonly labels: readonly string[]
  readonly series: readonly { readonly key: string; readonly name: string; readonly data: readonly (number | null)[] }[]
}

// ─────────────────────────────────────────────────────────────────────────────
// Exports
// ─────────────────────────────────────────────────────────────────────────────

/** Turns rows into bytes. Writers are streaming: `row` is called once per row, in order. */
export interface ExportWriter {
  readonly extension: string
  readonly contentType: string
  /** Bytes before the first row (a header line), or undefined. */
  start(columns: readonly ExportColumn[]): string | Uint8Array | undefined
  row(values: readonly unknown[], columns: readonly ExportColumn[]): string | Uint8Array
  /** Bytes after the last row, or undefined. */
  end(): string | Uint8Array | undefined
  /**
   * A writer that cannot hand over bytes per row (a ZIP container such as XLSX) implements this instead: it
   * owns the output file. When present, `start`, `row` and `end` are not called. `signal` aborts when the run
   * is lost or stopped. Optional and additive: the synchronous form keeps working unchanged. A multi-sheet
   * export opens with no columns: the sink has no sheet until `sheet()` is called.
   */
  open?(file: string, columns: readonly ExportColumn[], signal: AbortSignal): Promise<ExportSink>
}

/** The asynchronous side of {@link ExportWriter.open}. `row` resolves when the row is buffered or written. */
export interface ExportSink {
  row(values: readonly unknown[]): Promise<void>
  /** Switches the output to a new sheet with these columns. Only writers with sheets implement it. */
  sheet?(name: string, columns: readonly ExportColumn[]): Promise<void>
  /** Finishes the file. `writeRows` reads its size afterwards. */
  close(): Promise<void>
}

export interface ExportColumn {
  /** Row key read from each query row. */
  readonly key: string
  /** Header text. Default: the key. */
  readonly label?: string
  /** Formats the value before the writer sees it. */
  readonly format?: (value: unknown, row: Row) => unknown
}

export interface ExportContext {
  readonly runId: string
  readonly user: string
  readonly actor: Actor | undefined
  readonly db: ReportClient
  /**
   * Records what the run is doing now (at most 120 characters, cut). Needs `reportsStageMigration()`; without it
   * this is a no-op with one warning, so the export still succeeds.
   */
  stage(text: string): Promise<void>
  /**
   * Stores a JSON object on the run (at most 64 KiB, else FCT_E082). Needs `reportsStageMigration()`; without it
   * this is a no-op with one warning.
   */
  meta(value: Readonly<Record<string, unknown>>): Promise<void>
}

/** The rows of one sheet, streamed in order. Return a query builder (streamed with `stream()`) or any async iterable. */
export type ExportQuery<P> = (params: P, ctx: ExportContext) => QueryBuilder | AsyncIterable<Row> | Promise<QueryBuilder | AsyncIterable<Row>>

/** One sheet of a multi-sheet export: its name, its columns and its own query. */
export interface ExportSheetInput<P> {
  readonly name: string
  readonly columns: readonly (ExportColumn | string)[]
  readonly query: ExportQuery<P>
}

export interface ExportInput<P> {
  /** Stable key: one run per key and user at a time. */
  readonly name: string
  /** Columns of a single-sheet export. Exclusive with `sheets`. */
  readonly columns?: readonly (ExportColumn | string)[]
  /** The rows of a single-sheet export, streamed in order. Exclusive with `sheets`. */
  readonly query?: ExportQuery<P>
  /** Several sheets written in order into one file, each with its own columns and query. Needs a format with sheets (xlsxWriter). Exclusive with `columns` and `query`. */
  readonly sheets?: readonly ExportSheetInput<P>[]
  /** `'csv'` (default), `'ndjson'`, or your own writer (for example XLSX). */
  readonly format?: 'csv' | 'ndjson' | ExportWriter
  /**
   * Required: validates `params` at request time (they come from a request and reach `query`). Use
   * `schema.object({})` when the export takes none. Params must be a plain JSON object of at most 64 KB.
   * Row scoping belongs in `query`, from `ctx.user` / `ctx.actor`, never from params.
   */
  readonly params: StandardSchemaV1<unknown, P>
  /** How long the file and its run stay before pruning, ms. Default 24 h. */
  readonly retainMs?: number
  /** Who may read the stored file: `'private'` (default) or `'public'`, passed to the disk as `PutOptions.visibility`. */
  readonly visibility?: 'private' | 'public'
}

export interface ExportSheetDefinition<P = unknown> {
  readonly name: string
  readonly columns: readonly ExportColumn[]
  readonly query: ExportQuery<P>
}

export interface ExportDefinition<P = unknown> {
  readonly kind: 'export'
  readonly name: string
  /** Columns of a single-sheet export; empty when `sheets` is set. */
  readonly columns: readonly ExportColumn[]
  /** The rows of a single-sheet export; undefined when `sheets` is set. */
  readonly query?: ExportQuery<P>
  /** The sheets of a multi-sheet export, in order; undefined for a single-sheet export. */
  readonly sheets?: readonly ExportSheetDefinition<P>[]
  readonly writer: ExportWriter
  readonly params: StandardSchemaV1<unknown, P>
  readonly retainMs: number
  readonly visibility?: 'private' | 'public'
}

/** Metadata of one output file produced by a split export run (`run.meta.parts`). */
export interface ExportPart {
  /** Storage path on the export disk. */
  readonly path: string
  /** Number of data rows written to this part. */
  readonly rows: number
  /** File size in bytes. */
  readonly bytes: number
  /** Lowercase hex SHA-256 digest of the part bytes. */
  readonly sha256: string
}

export type ExportStatus = 'queued' | 'running' | 'done' | 'failed' | 'expired'

export interface ExportRun {
  readonly id: string
  readonly key: string
  readonly user: string
  readonly paramsHash: string
  readonly status: ExportStatus
  readonly rows: number
  readonly bytes: number
  readonly path: string | null
  readonly error: string | null
  readonly attempts: number
  readonly startedAt: Temporal.Instant | null
  readonly finishedAt: Temporal.Instant | null
  /** Last liveness write of a running export (every `heartbeatMs`); the sweeper uses its age. */
  readonly heartbeatAt: Temporal.Instant | null
  readonly expiresAt: Temporal.Instant | null
  readonly createdAt: Temporal.Instant
  /** Last `ctx.stage()` text; null when never set or when the app has not run `reportsStageMigration()`. */
  readonly stage?: string | null
  /** Last `ctx.meta()` value; null when never set or when the app has not run `reportsStageMigration()`. */
  readonly meta?: Readonly<Record<string, unknown>> | null
  /** The error code of a failed run (for example FCT_E143); null when none, undefined without `reportsStageMigration()`. */
  readonly errorCode?: string | null
  /** Caller idempotency key; null when none, undefined without `reportsIdempotencyMigration()`. */
  readonly idempotencyKey?: string | null
}

export interface ExportProgress {
  readonly runId: string
  readonly key: string
  readonly user: string
  readonly status: ExportStatus
  readonly rows: number
  readonly bytes: number
  readonly error?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// Imports
// ─────────────────────────────────────────────────────────────────────────────

export type ImportMode = 'insert' | 'upsert'

export interface ImportInput<M extends ModelCtor> {
  readonly name: string
  /** Validates one source row; the output's keys are model attributes. */
  readonly columns: StandardSchemaV1
  /** Attributes that identify a row (a unique index on the model's table; the upsert conflict target). */
  readonly key: readonly string[]
  readonly target: M
  /** Default `'upsert'`. */
  readonly mode?: ImportMode
  /** Rows per commit transaction. Default 500. */
  readonly chunkSize?: number
}

export interface ImportDefinition<M extends ModelCtor = ModelCtor> {
  readonly kind: 'import'
  readonly name: string
  readonly columns: StandardSchemaV1
  readonly key: readonly string[]
  readonly target: M
  readonly mode: ImportMode
  readonly chunkSize: number
}

/**
 * staging → staged | stage_failed (terminal) · staged → validating → validated · validated | failed → committing
 * → committed | failed (resumable) · committed | failed | rollback_failed → rolling_back → rolled_back | rollback_failed.
 * `validating`, `committing` and `rolling_back` hold a lease; nothing else runs on the batch meanwhile.
 */
export type ImportBatchStatus = 'staging' | 'staged' | 'stage_failed' | 'validating' | 'validated' | 'committing' | 'committed' | 'failed' | 'rolling_back' | 'rolled_back' | 'rollback_failed'
export type ImportRowStatus = 'staged' | 'valid' | 'rejected' | 'committed'

export interface ImportBatch {
  readonly id: string
  readonly name: string
  /** Who staged it (`{ user }` or `currentActor()`), or null when nobody was known. */
  readonly owner: string | null
  readonly status: ImportBatchStatus
  readonly total: number
  readonly valid: number
  readonly rejected: number
  readonly committed: number
  readonly error: string | null
}

/** Where staged rows come from: CSV or NDJSON text (string or byte stream), or any row iterable (an XLSX reader). */
export type ImportSource =
  | { readonly csv: string | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string> }
  | { readonly ndjson: string | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string> }
  | { readonly rows: AsyncIterable<Readonly<Record<string, unknown>>> | Iterable<Readonly<Record<string, unknown>>> }

export interface RejectedRow {
  readonly line: number
  readonly data: Readonly<Record<string, unknown>>
  readonly errors: readonly { readonly path: string; readonly message: string }[]
}

export interface RollbackResult {
  readonly restored: number
  readonly deleted: number
}
