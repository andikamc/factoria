/**
 * Locked public contracts of `@factoria-js/database` (design §8).
 * Changing an exported type here changes the database driver contract and needs an ADR.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Values: dates and times are Temporal values, never `Date`.
// ─────────────────────────────────────────────────────────────────────────────

/** Values that can be bound to a query and that rows may contain. */
export type DbValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | Uint8Array
  | Temporal.PlainDate
  | Temporal.PlainDateTime
  | Temporal.Instant

/** One result row. Prototype-less; column order follows the query. */
export type Row = Readonly<Record<string, DbValue>>

/**
 * A parsed JSON value: what a `json` column holds with `json: 'object'` on `mysql()`, `postgres()` or `sqlite()`.
 * It is not a `DbValue`, so a row read that way is typed `Row` but its JSON columns must be read with `rowOf(row).json()`.
 */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue }

export interface QueryResult<R extends Row = Row> {
  readonly rows: readonly R[]
  /** Rows changed by INSERT/UPDATE/DELETE. `0` for SELECT. */
  readonly rowCount: number
  /** For INSERT on engines without RETURNING (MySQL, SQLite): the last generated id, else `undefined`. */
  readonly insertId: number | bigint | undefined
}

// ─────────────────────────────────────────────────────────────────────────────
// Dialect: everything engine-specific about building SQL. Pure, no I/O.
// ─────────────────────────────────────────────────────────────────────────────

/** Column types understood by the schema builder and the Temporal mapping. */
export type ColumnType =
  | 'increments'
  | 'bigIncrements'
  | 'integer'
  | 'bigInteger'
  | 'decimal'
  | 'float'
  | 'boolean'
  | 'string'
  | 'text'
  | 'json'
  | 'uuid'
  | 'binary'
  | 'date'
  | 'datetime'
  | 'timestamptz'
  | 'enum'
  | 'vector'

export interface ColumnDefinition {
  readonly name: string
  readonly type: ColumnType
  readonly nullable: boolean
  readonly unique: boolean
  readonly primary: boolean
  /** A literal default; SQL expressions are not allowed here. */
  readonly default?: DbValue
  /** `string` length, `decimal` [precision, scale]. */
  readonly length?: number
  readonly precision?: readonly [number, number]
  /** `enum` columns: the allowed values (MySQL ENUM, SQLite CHECK). */
  readonly enumValues?: readonly string[]
  /** `enum` columns on PostgreSQL: the native enum type created with `createEnum()`. */
  readonly enumType?: string
  /** `vector` columns: the number of dimensions (1 to 16000, pgvector's limit). */
  readonly dimensions?: number
  readonly references?: { readonly table: string; readonly column: string; readonly onDelete?: 'cascade' | 'restrict' | 'set null' }
}

export interface IndexDefinition {
  readonly name: string
  readonly table: string
  readonly columns: readonly string[]
  readonly unique: boolean
  /** PostgreSQL `CREATE INDEX CONCURRENTLY`. Ignored by engines without it. */
  readonly concurrently: boolean
}

export interface Dialect {
  readonly name: 'postgres' | 'mysql' | 'sqlite' | (string & {})
  /** Quotes one identifier (`"users"`, `` `users` ``). Rejects names containing NUL. */
  quoteIdentifier(name: string): string
  /** Placeholder for the parameter at `index` (0-based): `$1` or `?`. */
  placeholder(index: number): string
  /** True when INSERT/UPDATE/DELETE support `RETURNING`. */
  readonly supportsReturning: boolean
  /** True when DDL runs inside a transaction (PostgreSQL, SQLite), so a failed migration leaves no trace. */
  readonly transactionalDdl: boolean
  /** SQL type for a column definition. */
  columnType(column: ColumnDefinition): string
  /** Converts a bound value to what the client library expects (e.g. Temporal → string). */
  toDriver(value: DbValue, type?: ColumnType): unknown
  /** Converts a raw column value to a `DbValue`, using the column type when known. */
  fromDriver(value: unknown, type?: ColumnType): DbValue
  /** Statement run before each migration (e.g. `SET lock_timeout = '5s'`), or undefined. */
  migrationPreamble(): string | undefined
  /**
   * Optional (ADR 0014): appends LIMIT/OFFSET in the engine's own syntax (e.g. `OFFSET … ROWS FETCH NEXT … ROWS ONLY`).
   * `bind` adds a binding and returns its placeholder; call it in the order the placeholders appear.
   * Without it the builder writes `limit ? offset ?`.
   */
  paginate?(sql: string, limit: number | undefined, offset: number | undefined, bind: (value: DbValue) => string, hasOrderBy: boolean): string
  /**
   * Optional (ADR 0014): the whole INSERT for already quoted `table`/`columns` and placeholder `tuples`
   * (e.g. SQL Server's `OUTPUT inserted.*`). Without it the builder writes `insert … values …` plus `returning *`
   * when `supportsReturning`.
   */
  compileInsert?(table: string, columns: readonly string[], tuples: readonly string[]): string
  /** Optional (ADR 0014): alias clause for a derived table (`as "x"` by default; Oracle takes no `as`). */
  subqueryAlias?(quotedAlias: string): string
  /**
   * Optional (ADR 0014, schema hooks): catalog SQL for `schema.hasTable` / `schema.columns` of the unquoted `table`.
   * `hasTable` returns a row when the table exists; `columns` returns `name`, `type` and `nullable` (`'YES'`/`'NO'`)
   * in column order, with names as the engine stores them (an engine that folds identifiers, such as Oracle, cannot
   * return the app's original case). Without it the builder queries `information_schema`.
   */
  schemaCatalog?(table: string): { readonly hasTable: string; readonly columns: string; readonly bindings: readonly DbValue[] }
  /** Optional (ADR 0014): ADD of one column, from the quoted table and the column definition. Default `alter table t add column …`. */
  addColumnSql?(quotedTable: string, columnSql: string): string
  /** Optional (ADR 0014): drops column `column` of `table` (unquoted names). Default `alter table t drop column c`. */
  dropColumnSql?(table: string, column: string): string
  /** Optional (ADR 0014): renames a column (unquoted names). Default `alter table t rename column a to b`. */
  renameColumnSql?(table: string, from: string, to: string): string
  /** Optional (ADR 0014): drops index `name` of `table` (unquoted names). Default `drop index if exists name`. */
  dropIndexSql?(table: string, name: string): string
  /** Optional (ADR 0014): true when a column's `default` must come before its constraints (Oracle). Default false. */
  readonly defaultBeforeConstraints?: boolean
  /**
   * Optional: the row-lock suffix of a SELECT (`for update …`), or `''` when the engine has no row locks
   * (SQLite). Engines without this member reject `forUpdate()`/`forShare()` with FCT_E075.
   */
  rowLock?(mode: RowLockMode, options: RowLockOptions): string
  /** Optional: the statement for a native enum type operation. Engines without it reject the enum operations with FCT_E075. */
  enumTypeSql?(operation: EnumTypeOperation): string
}

// ─────────────────────────────────────────────────────────────────────────────
// Connection and driver
// ─────────────────────────────────────────────────────────────────────────────

/** SQL text with its bindings in placeholder order, as `toSQL()` returns it. */
export interface CompiledQuery {
  readonly sql: string
  readonly bindings: readonly DbValue[]
}

export interface QueryOptions {
  /** Aborts the query; drivers cancel it on the server where the engine allows. */
  readonly signal?: AbortSignal
}

/** Something that runs SQL: a connection, a transaction, or a savepoint. */
export interface Queryable {
  readonly dialect: Dialect
  query<R extends Row = Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): Promise<QueryResult<R>>
  /** Rows one at a time, without loading the whole result in memory. */
  stream<R extends Row = Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): AsyncIterable<R>
}

export interface DriverTransaction extends Queryable {
  commit(): Promise<void>
  rollback(): Promise<void>
  /** Nested transaction as a SAVEPOINT. */
  savepoint(): Promise<DriverTransaction>
}

/** A pooled connection to one database, as returned by `DatabaseDriver.connect`. */
export interface DriverConnection extends Queryable {
  /** Starts a transaction on a dedicated pooled connection. */
  begin(): Promise<DriverTransaction>
  /** Closes the pool; waits for checked-out connections up to `timeout` ms. */
  close(options?: { readonly timeout?: number }): Promise<void>
}

export interface DatabaseDriver<Options = unknown> {
  readonly name: string
  readonly dialect: Dialect
  /** Connects lazily-loaded client libraries: `pg` and `mysql2` are imported here, never at module load. */
  connect(options: Options): Promise<DriverConnection>
}

/** Returned by `postgres()`, `mysql()`, `sqlite()`: a driver plus its options, resolved on first use. */
export interface ConnectionConfig<Options = unknown> {
  /** Known before connecting, so SQL can be built without loading the client library. */
  readonly dialect: Dialect
  readonly driver: () => Promise<DatabaseDriver<Options>>
  /**
   * Read replicas: plain reads go to one of these (round-robin); writes, transactions and
   * streams stay on the primary. After a request writes, its later reads use the primary too
   * ("sticky"), so it reads its own writes despite replication lag. Same dialect as the primary.
   */
  readonly replicas?: readonly ConnectionConfig<Options>[]
  readonly options: Options
  /** Pool size where the engine has a pool. Default 10. */
  readonly pool?: { readonly max?: number }
}

/** The named connections of an app and which one is the default. Built with `defineDatabaseConfig()`. */
export interface DatabaseConfig<Names extends string = string> {
  readonly default: Names
  readonly connections: { readonly [K in Names]: ConnectionConfig }
}

// ─────────────────────────────────────────────────────────────────────────────
// Query builder
// ─────────────────────────────────────────────────────────────────────────────

/** Comparison operators accepted by `where()`. */
export type Operator = '=' | '!=' | '<>' | '<' | '<=' | '>' | '>=' | 'like' | 'not like' | 'ilike'
/** Sort direction for `orderBy()`. */
export type Direction = 'asc' | 'desc'

/** `update` takes an exclusive row lock (`FOR UPDATE`); `share` a shared one (`FOR SHARE`). */
export type RowLockMode = 'update' | 'share'

export interface RowLockOptions {
  /** Skip rows another transaction has locked instead of waiting. PostgreSQL, MySQL 8+. */
  readonly skipLocked?: boolean
  /** Fail at once with FCT_E165 when a row is locked. PostgreSQL, MySQL 8+. Cannot be combined with `skipLocked`. */
  readonly noWait?: boolean
  /** PostgreSQL only: lock the rows of this table in a join (`FOR UPDATE OF t`). */
  readonly of?: string
}

/** The distance measures of pgvector: `cosine` (`<=>`), `l2` (`<->`) and `inner` (negative inner product `<#>`). */
export type VectorMetric = 'cosine' | 'l2' | 'inner'

/** A native enum change: `create type`, `drop type` or `alter type … add value`. Built by the schema builder. */
export type EnumTypeOperation =
  | { readonly kind: 'create'; readonly name: string; readonly values: readonly string[] }
  | { readonly kind: 'drop'; readonly name: string }
  | { readonly kind: 'addValue'; readonly name: string; readonly value: string; readonly before?: string; readonly after?: string }

/** One page of an offset-paginated query, as `paginate()` returns it. */
export interface Page<R extends Row> {
  readonly data: readonly R[]
  readonly page: number
  readonly perPage: number
  readonly total: number
  readonly lastPage: number
}

export interface CursorPage<R extends Row> {
  readonly data: readonly R[]
  /** Opaque cursor for the next page, or `null` on the last page. Base64url of the ordering values. */
  readonly next: string | null
}

/** Immutable: every method returns a new builder. Identifiers are always quoted; values are always bound. */
export interface QueryBuilder<R extends Row = Row> {
  select(...columns: readonly string[]): QueryBuilder<R>
  where(column: string, value: DbValue): QueryBuilder<R>
  where(column: string, operator: Operator, value: DbValue): QueryBuilder<R>
  orWhere(column: string, value: DbValue): QueryBuilder<R>
  orWhere(column: string, operator: Operator, value: DbValue): QueryBuilder<R>
  whereIn(column: string, values: readonly DbValue[]): QueryBuilder<R>
  whereNotIn(column: string, values: readonly DbValue[]): QueryBuilder<R>
  whereNull(column: string): QueryBuilder<R>
  whereNotNull(column: string): QueryBuilder<R>
  whereBetween(column: string, range: readonly [DbValue, DbValue]): QueryBuilder<R>
  /** `(…)` group of conditions joined with AND. */
  whereGroup(build: (group: QueryBuilder<R>) => QueryBuilder<R>): QueryBuilder<R>
  /** Raw condition with `?` placeholders, bound in order. */
  whereRaw(sql: string, bindings?: readonly DbValue[]): QueryBuilder<R>
  join(table: string, left: string, operator: '=' | '!=' | '<' | '>' | '<=' | '>=', right: string): QueryBuilder<R>
  /** Inner join on several ANDed conditions, each `[left, operator, right]`. An empty list throws FCT_E075. */
  join(table: string, on: readonly (readonly [left: string, operator: '=' | '!=' | '<' | '>' | '<=' | '>=', right: string])[]): QueryBuilder<R>
  leftJoin(table: string, left: string, operator: '=' | '!=' | '<' | '>' | '<=' | '>=', right: string): QueryBuilder<R>
  /** Left join on several ANDed conditions, each `[left, operator, right]`. An empty list throws FCT_E075. */
  leftJoin(table: string, on: readonly (readonly [left: string, operator: '=' | '!=' | '<' | '>' | '<=' | '>=', right: string])[]): QueryBuilder<R>
  orderBy(column: string, direction?: Direction): QueryBuilder<R>
  groupBy(...columns: readonly string[]): QueryBuilder<R>
  limit(count: number): QueryBuilder<R>
  offset(count: number): QueryBuilder<R>

  /** SQL and bindings for the SELECT, without running it. */
  toSQL(): CompiledQuery
  get(options?: QueryOptions): Promise<readonly R[]>
  first(options?: QueryOptions): Promise<R | undefined>
  /** Throws FCT_E073 when no row matches. */
  firstOrFail(options?: QueryOptions): Promise<R>
  count(options?: QueryOptions): Promise<number>
  /** Offset pagination; `page` starts at 1. */
  paginate(page: number, perPage: number, options?: QueryOptions): Promise<Page<R>>
  /**
   * Keyset pagination (#37). Needs at least one `orderBy`; the last ordering column must be unique
   * (add the primary key). Rows inserted between pages never cause duplicates or skips.
   */
  cursorPaginate(perPage: number, cursor?: string | null, options?: QueryOptions): Promise<CursorPage<R>>
  stream(options?: QueryOptions): AsyncIterable<R>

  /** INSERT one or many rows. Returns generated ids where the engine provides them. */
  insert(values: Readonly<Record<string, DbValue>> | readonly Readonly<Record<string, DbValue>>[], options?: QueryOptions): Promise<QueryResult>
  /** UPDATE rows matching the WHERE clauses. A builder without WHERE throws FCT_E074. */
  update(values: Readonly<Record<string, DbValue>>, options?: QueryOptions): Promise<number>
  /** DELETE rows matching the WHERE clauses. A builder without WHERE throws FCT_E074. */
  delete(options?: QueryOptions): Promise<number>
  /**
   * INSERT … ON CONFLICT (PostgreSQL, SQLite, libSQL) or ON DUPLICATE KEY (MySQL, MariaDB) in chunks of `chunkSize`
   * (default 500). `update` defaults to every column not in `uniqueBy`; `update: []` does nothing on conflict.
   * Resolves the total affected row count. Builder WHERE clauses are not used, as with insert().
   */
  upsert(rows: readonly Readonly<Record<string, DbValue>>[], options: { readonly uniqueBy: readonly string[]; readonly update?: readonly string[]; readonly chunkSize?: number }, queryOptions?: QueryOptions): Promise<number>
  /**
   * INSERT that skips rows that conflict with an existing unique key, in chunks of 500. PostgreSQL, SQLite and libSQL
   * use `on conflict do nothing`; MySQL and MariaDB use `on duplicate key update <first column> = <first column>`
   * (not `insert ignore`, which would also hide data errors). Resolves the affected row count.
   */
  insertOrIgnore(rows: readonly Readonly<Record<string, DbValue>>[], options?: QueryOptions): Promise<number>
  /**
   * Yields batches of rows in ascending `column` (default `id`) by keyset, keeping the WHERE and join clauses. Each batch
   * is its own query. Stops after a batch shorter than `size`. A builder with orderBy, limit or offset throws FCT_E075.
   */
  chunkById(size: number, options?: { readonly column?: string; readonly after?: DbValue }): AsyncIterable<readonly R[]>
  /** Smallest value of `column` over the matching rows, or `null` when there are none. Ignores orderBy, limit and offset; throws FCT_E075 after groupBy(). */
  min(column: string, options?: QueryOptions): Promise<DbValue | null>
  /** Largest value of `column` over the matching rows, or `null` when there are none. Same rules as `min()`. */
  max(column: string, options?: QueryOptions): Promise<DbValue | null>
  /** Sum of `column` over the matching rows, or `null` when there are none. Same rules as `min()`. */
  sum(column: string, options?: QueryOptions): Promise<DbValue | null>
  /**
   * Locks the selected rows until the transaction ends: `for update`. Use it inside a transaction; outside one the lock
   * ends with the statement. SQLite has one writer, so it is a no-op there. MSSQL and Oracle reject it (FCT_E075).
   */
  forUpdate(options?: RowLockOptions): QueryBuilder<R>
  /** A shared row lock (`for share`; MySQL `lock in share mode` when no modifier is given). Same rules as `forUpdate()`. */
  forShare(options?: RowLockOptions): QueryBuilder<R>
  /**
   * PostgreSQL (pgvector) only: orders by the distance from `column` to `vector`, nearest first by default.
   * `vector` is bound as a parameter, never spliced into the SQL. Cannot be combined with cursorPaginate().
   */
  orderByVectorDistance(column: string, vector: readonly number[], options?: { readonly metric?: VectorMetric; readonly direction?: Direction }): QueryBuilder<R>
  /** PostgreSQL (pgvector) only: keeps the rows whose distance to `vector` compares true against `max`, e.g. `'<', 0.3`. */
  whereVectorDistance(column: string, vector: readonly number[], operator: '<' | '<=' | '>' | '>=', max: number, options?: { readonly metric?: VectorMetric }): QueryBuilder<R>
}

// ─────────────────────────────────────────────────────────────────────────────
// Database
// ─────────────────────────────────────────────────────────────────────────────

/** A transaction as seen by application code. `await using` rolls back unless `commit()` ran (#6). */
export interface Transaction extends Queryable, AsyncDisposable {
  from<R extends Row = Row>(table: string): QueryBuilder<R>
  rawQuery<R extends Row = Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): Promise<QueryResult<R>>
  commit(): Promise<void>
  rollback(): Promise<void>
  /** Nested transaction through a SAVEPOINT. */
  transaction(): Promise<Transaction>
  transaction<T>(work: (trx: Transaction) => Promise<T>): Promise<T>
  readonly committed: boolean
}

/** One named connection. */
export interface Database extends Queryable {
  readonly name: string
  from<R extends Row = Row>(table: string): QueryBuilder<R>
  rawQuery<R extends Row = Row>(sql: string, bindings?: readonly DbValue[], options?: QueryOptions): Promise<QueryResult<R>>
  /** `await using trx = await db.transaction()` — rolls back on scope exit unless committed. */
  transaction(): Promise<Transaction>
  /** Callback form: commits when `work` resolves, rolls back and rethrows the original error when it throws. */
  transaction<T>(work: (trx: Transaction) => Promise<T>): Promise<T>
  /** Another named connection from the same manager. */
  connection(name: string): Database
  readonly schema: SchemaBuilder
}

/** Holds every named connection; connections open lazily on first query. */
export interface DatabaseManager extends Database {
  /** Closes every opened connection. Called on app shutdown. */
  close(): Promise<void>
  /** Names of configured connections. */
  readonly names: readonly string[]
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema builder and migrations
// ─────────────────────────────────────────────────────────────────────────────

/** Modifiers chained after a column definition in a `createTable()` callback. */
export interface ColumnBuilder {
  nullable(): ColumnBuilder
  unique(): ColumnBuilder
  primary(): ColumnBuilder
  default(value: DbValue): ColumnBuilder
  references(table: string, column?: string, onDelete?: 'cascade' | 'restrict' | 'set null'): ColumnBuilder
}

export interface TableBuilder {
  increments(name?: string): ColumnBuilder
  bigIncrements(name?: string): ColumnBuilder
  integer(name: string): ColumnBuilder
  bigInteger(name: string): ColumnBuilder
  decimal(name: string, precision?: number, scale?: number): ColumnBuilder
  float(name: string): ColumnBuilder
  boolean(name: string): ColumnBuilder
  string(name: string, length?: number): ColumnBuilder
  text(name: string): ColumnBuilder
  json(name: string): ColumnBuilder
  uuid(name: string): ColumnBuilder
  binary(name: string): ColumnBuilder
  date(name: string): ColumnBuilder
  datetime(name: string): ColumnBuilder
  timestamptz(name: string): ColumnBuilder
  /** `created_at` and `updated_at` as `timestamptz`. */
  timestamps(): void
  /**
   * An enum column. PostgreSQL uses the native type `enumType` (created with `createEnum()`); MySQL uses an inline
   * ENUM of `values`; SQLite stores text with a CHECK constraint.
   */
  enum(name: string, options: { readonly values?: readonly string[]; readonly enumType?: string }): ColumnBuilder
  /** pgvector `vector(dimensions)` column. PostgreSQL only; other engines throw FCT_E075. */
  vector(name: string, dimensions: number): ColumnBuilder
}

export interface IndexOptions {
  readonly name?: string
  readonly unique?: boolean
  /** Required for PostgreSQL indexes on existing tables unless `safetyAssured`. */
  readonly concurrently?: boolean
  /** PostgreSQL index method: `btree` (default), `hash`, `gin`, `gist`, `brin`, `hnsw` or `ivfflat` (pgvector). Other engines reject it. */
  readonly using?: 'btree' | 'hash' | 'gin' | 'gist' | 'brin' | 'hnsw' | 'ivfflat'
  /** PostgreSQL operator class applied to every indexed column, e.g. `vector_cosine_ops`. Other engines reject it. */
  readonly opclass?: string
}

export interface SchemaBuilder {
  createTable(name: string, build: (table: TableBuilder) => void): SchemaBuilder
  dropTable(name: string): SchemaBuilder
  dropTableIfExists(name: string): SchemaBuilder
  addColumn(table: string, build: (table: TableBuilder) => void): SchemaBuilder
  dropColumn(table: string, column: string): SchemaBuilder
  renameColumn(table: string, from: string, to: string): SchemaBuilder
  createIndex(table: string, columns: readonly string[], options?: IndexOptions): SchemaBuilder
  dropIndex(table: string, name: string): SchemaBuilder
  /** PostgreSQL `create type … as enum (…)`. Other engines throw FCT_E075. */
  createEnum(name: string, values: readonly string[]): SchemaBuilder
  /** PostgreSQL `drop type`. The type must no longer be used by a column. Other engines throw FCT_E075. */
  dropEnum(name: string): SchemaBuilder
  /** PostgreSQL `alter type … add value`, optionally `before` or `after` an existing value. Other engines throw FCT_E075. */
  addEnumValue(name: string, value: string, options?: { readonly before?: string; readonly after?: string }): SchemaBuilder
  /** Raw DDL; runs as is. Use only for what the builder cannot express. */
  raw(sql: string): SchemaBuilder
  /** The planned statements, in order. */
  toSQL(): readonly string[]
  hasTable(name: string): Promise<boolean>
  /** Columns of an existing table, for schema comparison (Phase 4 `--diff`). */
  columns(table: string): Promise<readonly { readonly name: string; readonly type: string; readonly nullable: boolean }[]>
}

export interface MigrationContext {
  readonly schema: SchemaBuilder
  readonly db: Queryable
  /** Marks a dangerous operation as reviewed, with the reason. */
  safetyAssured(reason: string): void
}

export interface Migration {
  readonly kind: 'migration'
  up(context: MigrationContext): void | Promise<void>
  down(context: MigrationContext): void | Promise<void>
  /** PostgreSQL CONCURRENTLY operations cannot run in a transaction; set false for them. Default true. */
  readonly transaction?: boolean
}

/** A migration's name, the batch it ran in and when, or `undefined` for a pending one. */
export interface MigrationStatus {
  readonly name: string
  readonly batch: number | undefined
  readonly ranAt: Temporal.Instant | undefined
}

/** A migration operation that the safety checks refuse, with the statement and how to fix it. */
export interface SafetyViolation {
  readonly migration: string
  readonly statement: string
  readonly rule: string
  readonly suggestion: string
}

export interface MigrationRunOptions {
  /** Print SQL instead of running it (`fct migrate --dry-run`). */
  readonly dryRun?: boolean
  readonly connection?: string
}

export interface MigrationRunResult {
  readonly ran: readonly string[]
  /** SQL per migration, in run order (always filled; executed unless dryRun). */
  readonly sql: readonly { readonly migration: string; readonly statements: readonly string[] }[]
}

export interface Migrator {
  status(): Promise<readonly MigrationStatus[]>
  /** Runs pending migrations as one batch. Unsafe operations without `safetyAssured` throw FCT_E072 before anything runs. */
  migrate(options?: MigrationRunOptions): Promise<MigrationRunResult>
  /** Reverts the last batch (or `steps` batches). */
  rollback(options?: MigrationRunOptions & { readonly steps?: number }): Promise<MigrationRunResult>
  /** Drops every table the migrations created, then clears the migrations table. */
  reset(options?: MigrationRunOptions): Promise<MigrationRunResult>
}

/** A seeder for `fct db:seed`, made with `defineSeeder()`. */
export interface Seeder {
  readonly kind: 'seeder'
  run(db: Database): Promise<void>
}

/** Options of the `database()` plugin beyond the connections. */
export interface DatabasePluginOptions {
  /** Directory of migration files, relative to the app root. Default `database/migrations`. */
  readonly migrations?: string
  /** Directory of seeder files, relative to the app root. Default `database/seeders`. */
  readonly seeders?: string
}
