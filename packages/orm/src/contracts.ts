/**
 * Locked public contracts of `@factoria-js/orm` (design §8).
 * Changing an exported type here changes the ORM API and needs an ADR.
 */
import type { ColumnType, Database, DbValue, Direction, Operator, Transaction } from '@factoria-js/database'

/** Offset page of models (same shape as the database `Page`, which is limited to rows). */
export interface Page<T> {
  readonly data: readonly T[]
  readonly page: number
  readonly perPage: number
  readonly total: number
  readonly lastPage: number
}

/** Keyset page of models; `next` is an opaque cursor or `null` on the last page. */
export interface CursorPage<T> {
  readonly data: readonly T[]
  readonly next: string | null
}

// ─────────────────────────────────────────────────────────────────────────────
// Columns
// ─────────────────────────────────────────────────────────────────────────────

/** How a column gets its value when the caller leaves it out. */
export type Generated = 'increments' | 'uuidv7' | 'createdAt' | 'updatedAt'

export interface ColumnMeta {
  readonly type: ColumnType
  readonly nullable: boolean
  readonly unique: boolean
  readonly primary: boolean
  readonly default?: DbValue
  readonly length?: number
  readonly precision?: readonly [number, number]
  readonly generated?: Generated
  /** Database column name; defaults to the attribute name in snake_case (`createdAt` → `created_at`). */
  readonly column?: string
  readonly references?: { readonly table: string; readonly column: string; readonly onDelete?: 'cascade' | 'restrict' | 'set null' }
  /** `col.encrypted()`: the column holds app-encrypted text; `deterministic` adds a `<column>_bidx` blind index. */
  readonly encrypted?: { readonly deterministic: boolean }
}

/**
 * A column of type `T`. `Optional` is true when `create()` may leave it out (nullable, defaulted
 * or generated). Builders are immutable.
 */
export interface Column<T, Optional extends boolean = false> {
  readonly meta: ColumnMeta
  /** Type-level only. */
  readonly '~type'?: T
  readonly '~optional'?: Optional
  nullable(): Column<T | null, true>
  unique(): Column<T, Optional>
  default(value: T & DbValue): Column<T, true>
  /** Overrides the snake_case database column name. */
  column(name: string): Column<T, Optional>
  references(table: string, column?: string, onDelete?: 'cascade' | 'restrict' | 'set null'): Column<T, Optional>
}

/** `col.uuid()`: `.primary()` makes it a UUIDv7 primary key generated on insert (#31). */
export interface UuidColumn extends Column<string, false> {
  primary(): Column<string, true>
}

/** `col.timestamp()`: a `timestamptz` read as `Temporal.Instant`. */
export interface TimestampColumn extends Column<Temporal.Instant, false> {
  /** Set to now on insert. */
  autoCreate(): Column<Temporal.Instant, true>
  /** Set to now on insert and on every update. */
  autoUpdate(): Column<Temporal.Instant, true>
}

export type Columns = Readonly<Record<string, Column<unknown, boolean>>>

/** Attribute types of a column set. */
export type Attributes<C extends Columns> = { -readonly [K in keyof C]: C[K] extends Column<infer T, boolean> ? T : never }

type OptionalKeys<C extends Columns> = { [K in keyof C]: C[K] extends Column<unknown, true> ? K : never }[keyof C]
type RequiredKeys<C extends Columns> = Exclude<keyof C, OptionalKeys<C>>

/** What `create()` needs: required columns, plus any optional ones. */
export type CreateInput<C extends Columns> = { [K in RequiredKeys<C>]: Attributes<C>[K] } & { [K in OptionalKeys<C>]?: Attributes<C>[K] }

/** Refuses `any` and `unknown`: raw request data must be validated or filled first. */
export type Checked<Input, Expected> = 0 extends 1 & Input ? never : unknown extends Input ? never : Input extends Expected ? Input : Expected

declare const filledBrand: unique symbol
/** Returned by `Model.fill(input, allowList)`: only listed attributes survive. */
export type Filled<T> = T & { readonly [filledBrand]: true }

// ─────────────────────────────────────────────────────────────────────────────
// Relations
// ─────────────────────────────────────────────────────────────────────────────

declare const relationBrand: unique symbol
/** Marks a property as a relation for `with()` typing. */
export interface RelationBrand {
  readonly [relationBrand]?: true
}

export type HasMany<T> = readonly T[] & RelationBrand
export type HasOne<T> = (T & RelationBrand) | null
export type BelongsTo<T> = (T & RelationBrand) | null
export type BelongsToMany<T> = readonly T[] & RelationBrand

/** Relation property names of a model instance. */
export type RelationKeys<I> = { [K in keyof I]-?: [Extract<I[K], RelationBrand>] extends [never] ? never : K }[keyof I] & string

/** Relation names, with `.` for nested eager loading (`posts.comments`). */
export type RelationPath<I> = RelationKeys<I> | `${RelationKeys<I>}.${string}`

export interface HasManyOptions {
  /** Attribute on the related model. Default: the parent class name in camelCase + `Id` (`User` → `userId`). */
  readonly foreignKey?: string
  /** Attribute on this model. Default: the primary key. */
  readonly localKey?: string
}

export interface BelongsToOptions {
  /** Attribute on this model. Default: the relation name + `Id` (`author` → `authorId`). */
  readonly foreignKey?: string
  /** Attribute on the related model. Default: its primary key. */
  readonly ownerKey?: string
}

export interface BelongsToManyOptions {
  /** Pivot table. Default: both class names in snake_case, sorted, joined with `_` (`role_user`). */
  readonly pivot?: string
  /** Pivot column pointing to this model. Default: class name in snake_case + `_id`. */
  readonly foreignPivotKey?: string
  /** Pivot column pointing to the related model. Default: related class name in snake_case + `_id`. */
  readonly relatedPivotKey?: string
}

/** `user.related('roles')`: work on one relation of one loaded model. */
export interface RelatedHandle<T> {
  /** A query for the related models. */
  query(): ModelQuery<ModelCtor<T>>
  /** Inserts a related model with the foreign key set (hasMany, hasOne). */
  create(input: Readonly<Record<string, unknown>>): Promise<T>
  /** Adds pivot rows (belongsToMany). Existing pairs are skipped. */
  attach(ids: readonly (string | number | bigint)[]): Promise<void>
  /** Removes pivot rows; every row of this model when `ids` is omitted (belongsToMany). */
  detach(ids?: readonly (string | number | bigint)[]): Promise<number>
}

// ─────────────────────────────────────────────────────────────────────────────
// Model classes and instances
// ─────────────────────────────────────────────────────────────────────────────

/** Where a model query runs: the default database, another connection, or a transaction. */
export type QueryClient = Pick<Database, 'from' | 'dialect'> | Pick<Transaction, 'from' | 'dialect'>

export interface ModelDefinition {
  readonly table: string
  /** Named connection; default the manager's default connection. */
  readonly connection: string | undefined
  readonly columns: Readonly<Record<string, ColumnMeta>>
  /** Attribute name of the primary key. */
  readonly primaryKey: string
  /** Attribute holding the deletion time when the model soft-deletes, else undefined. */
  readonly softDeletes: string | undefined
  /** Attribute of the optimistic-lock counter (`version` option), else undefined. */
  readonly version?: string
  /** Resolved `slug` option, else undefined. */
  readonly slug?: ResolvedSlug
}

/** Methods every model instance has. Attribute names may not collide with them (FCT_E082). */
export interface ModelInstance {
  /** True once the row exists in the database. */
  readonly $exists: boolean
  /** Inserts or updates (only changed attributes). Constraint violations become FCT_E083 / FCT_E084 (422). */
  save(client?: QueryClient): Promise<this>
  /** Deletes the row by primary key; a soft-deleting model sets its deletion time instead. */
  delete(client?: QueryClient): Promise<void>
  /** Soft deletes: deletes the row for real. */
  forceDelete(client?: QueryClient): Promise<void>
  /** Soft deletes: clears the deletion time. */
  restore(client?: QueryClient): Promise<this>
  /** Soft deletes: true when the deletion time is set. */
  readonly $trashed: boolean
  /** Reloads the attributes from the database. */
  refresh(client?: QueryClient): Promise<this>
  /** Loads relations on this instance (the explicit, allowed form of lazy loading). */
  load(...relations: readonly string[]): Promise<this>
  /** Assigns checked input to attributes; like `create()`, refuses `any` and `unknown` at the type level. */
  merge(input: Readonly<Record<string, unknown>>): this
  related<T = unknown>(relation: string): RelatedHandle<T>
  /** Attributes and loaded relations; bigint as string, Temporal as ISO text. */
  toJSON(): Record<string, unknown>
}

/** Any model class. */
export interface ModelCtor<I = unknown> {
  new (): I
  readonly definition: ModelDefinition
}

/** Attribute map of a model class. */
export type AttributesOf<M> = M extends { readonly '~attributes'?: infer A } ? NonNullable<A> : never

/** A reusable query fragment (`static active = this.scope(q => q.where('active', true))`). */
export interface Scope<A> {
  readonly '~scope': (query: ScopeQuery<A>) => ScopeQuery<A>
}

/** The query methods a scope may use. */
export interface ScopeQuery<A> {
  where<K extends keyof A & string>(attribute: K, value: A[K]): ScopeQuery<A>
  where<K extends keyof A & string>(attribute: K, operator: Operator, value: A[K]): ScopeQuery<A>
  orWhere<K extends keyof A & string>(attribute: K, value: A[K]): ScopeQuery<A>
  orWhere<K extends keyof A & string>(attribute: K, operator: Operator, value: A[K]): ScopeQuery<A>
  whereIn<K extends keyof A & string>(attribute: K, values: readonly A[K][]): ScopeQuery<A>
  whereNull<K extends keyof A & string>(attribute: K): ScopeQuery<A>
  whereNotNull<K extends keyof A & string>(attribute: K): ScopeQuery<A>
  orderBy<K extends keyof A & string>(attribute: K, direction?: Direction): ScopeQuery<A>
  limit(count: number): ScopeQuery<A>
}

/** A typed query over one model. */
export interface ModelQuery<M extends ModelCtor, A = AttributesOf<M>, I = InstanceType<M>> {
  where<K extends keyof A & string>(attribute: K, value: A[K]): ModelQuery<M, A, I>
  where<K extends keyof A & string>(attribute: K, operator: Operator, value: A[K]): ModelQuery<M, A, I>
  orWhere<K extends keyof A & string>(attribute: K, value: A[K]): ModelQuery<M, A, I>
  orWhere<K extends keyof A & string>(attribute: K, operator: Operator, value: A[K]): ModelQuery<M, A, I>
  whereIn<K extends keyof A & string>(attribute: K, values: readonly A[K][]): ModelQuery<M, A, I>
  whereNotIn<K extends keyof A & string>(attribute: K, values: readonly A[K][]): ModelQuery<M, A, I>
  whereNull<K extends keyof A & string>(attribute: K): ModelQuery<M, A, I>
  whereNotNull<K extends keyof A & string>(attribute: K): ModelQuery<M, A, I>
  whereBetween<K extends keyof A & string>(attribute: K, range: readonly [A[K], A[K]]): ModelQuery<M, A, I>
  whereContains<K extends keyof A & string>(attribute: K, text: string, options?: { readonly mode?: 'contains' | 'startsWith' | 'endsWith' }): ModelQuery<M, A, I>
  orderBy<K extends keyof A & string>(attribute: K, direction?: Direction): ModelQuery<M, A, I>
  /** Selects only the named attributes; the primary key and version column are always included. */
  select<K extends keyof A & string>(...attributes: readonly K[]): ModelQuery<M, A, I>
  limit(count: number): ModelQuery<M, A, I>
  offset(count: number): ModelQuery<M, A, I>
  /** Eager-loads relations (and nested ones with `.`) in one query per relation. */
  with(...relations: readonly RelationPath<I>[]): ModelQuery<M, A, I>
  apply(scope: Scope<A>): ModelQuery<M, A, I>
  get(): Promise<I[]>
  first(): Promise<I | undefined>
  /** Throws FCT_E073 (404) when nothing matches. */
  firstOrFail(): Promise<I>
  count(): Promise<number>
  paginate(page: number, perPage: number): Promise<Page<I>>
  cursorPaginate(perPage: number, cursor?: string | null): Promise<CursorPage<I>>
  /** Bulk update of matching rows (no model events, no timestamps). */
  update(values: Partial<A>): Promise<number>
  /** Bulk delete of matching rows. On a soft-deleting model this sets the deletion time instead. */
  delete(): Promise<number>
  /** Soft deletes: include deleted rows too. */
  withTrashed(): ModelQuery<M, A, I>
  /** Soft deletes: only deleted rows. */
  onlyTrashed(): ModelQuery<M, A, I>
  /** Streams matching models in pages of `size`, ordered by primary key, without loading all rows. */
  each(size?: number): AsyncIterable<I>
}

/** Options of `Model.reencrypt()`. */
export interface ReencryptOptions {
  /** Rows read and rewritten per batch; default 500. */
  readonly batchSize?: number
}

/** Static side of `Model.define(table, columns)`. */
export interface ModelBase<C extends Columns> {
  new (): Attributes<C> & ModelInstance & RelationFactories
  readonly '~attributes'?: Attributes<C>
  readonly definition: ModelDefinition
  query<M extends ModelCtor>(this: M, client?: QueryClient): ModelQuery<M>
  all<M extends ModelCtor>(this: M, client?: QueryClient): Promise<InstanceType<M>[]>
  find<M extends ModelCtor>(this: M, id: string | number | bigint, client?: QueryClient): Promise<InstanceType<M> | undefined>
  /** Throws FCT_E073 (404). */
  findOrFail<M extends ModelCtor>(this: M, id: string | number | bigint, client?: QueryClient): Promise<InstanceType<M>>
  /**
   * Inserts one row from checked input: validator output, `fill(input, allowList)`, or an object
   * written in code. `any` and `unknown` are type errors.
   */
  create<M extends ModelCtor, I>(this: M, input: Checked<I, CreateInput<C>>, client?: QueryClient): Promise<InstanceType<M>>
  /** Keeps only `allowList` attributes of untrusted input (Ecto `cast`). Values are not validated. */
  fill<const K extends keyof C & string>(input: unknown, allowList: readonly K[]): Filled<Partial<Pick<Attributes<C>, K>>>
  /** A new, unsaved instance. */
  make<M extends ModelCtor, I>(this: M, input?: Checked<I, Partial<Attributes<C>>>): InstanceType<M>
  scope(build: (query: ScopeQuery<Attributes<C>>) => ScopeQuery<Attributes<C>>): Scope<Attributes<C>>
  /**
   * Inserts `rows`, updating (or skipping) rows whose `uniqueBy` key exists, in one statement per batch.
   * Returns the affected count as the engine reports it (MySQL counts an updated row as 2, an unchanged one as 0).
   * Dialects other than PostgreSQL, SQLite/libSQL and MySQL/MariaDB throw FCT_E075.
   */
  upsert<M extends ModelCtor>(this: M, rows: readonly CreateInput<C>[], options: UpsertOptions<keyof C & string>, client?: QueryClient): Promise<number>
  /**
   * The first row matching every attribute of `lookup`, else a new row of `lookup` + `values`. Safe under
   * concurrency: a unique violation re-reads with the lookup. A unique key held by a row that does not match the
   * whole lookup (or is soft-deleted) throws FCT_E120 instead of reusing or overwriting it.
   */
  firstOrCreate<M extends ModelCtor, L, V = {}>(this: M, lookup: Checked<L, Partial<Attributes<C>>>, values?: Checked<V, Partial<Attributes<C>>>, client?: QueryClient): Promise<InstanceType<M>>
  /** Like `firstOrCreate()`, and then writes `values` to the found row. Same concurrency rules and FCT_E120. */
  updateOrCreate<M extends ModelCtor, L, V>(this: M, lookup: Checked<L, Partial<Attributes<C>>>, values: Checked<V, Partial<Attributes<C>>>, client?: QueryClient): Promise<InstanceType<M>>
  /**
   * Removes duplicate rows by `by`, keeping the lowest (`'min'`) or highest (`'max'`) primary key per group.
   * Soft-deletes the others in chunks and tags them for `restoreDeduped(tag)`; a model without soft deletes
   * needs `force: true` (rows are deleted, with a snapshot to restore from). Needs the `model_changes` table.
   */
  dedupe<M extends ModelCtor>(this: M, options: DedupeOptions<keyof C & string>, client?: QueryClient): Promise<DedupeResult>
  /** Brings back exactly the rows one `dedupe()` removed. Returns how many were restored. */
  restoreDeduped<M extends ModelCtor>(this: M, tag: string, client?: QueryClient): Promise<number>
  /**
   * Rewrites every encrypted column of every row (trashed rows included) with the current app key, and its blind
   * index, so the previous key can be removed. Plaintext is decrypted with any key the app accepts. Guarded by the
   * version column when the model has one; does not bump it and writes no history. Returns the rows rewritten.
   * Throws FCT_E024 when the model has no encrypted columns.
   */
  reencrypt<M extends ModelCtor>(this: M, options?: ReencryptOptions, client?: QueryClient): Promise<number>
}

export interface UpsertOptions<K extends string = string> {
  /** Attributes of a unique index or the primary key (PostgreSQL and SQLite need an index on exactly these). */
  readonly uniqueBy: readonly K[]
  /**
   * Attributes to overwrite on a conflict. Default: every given attribute except `uniqueBy`, the primary key and
   * `autoCreate` timestamps. `[]` keeps existing rows unchanged (`do nothing`). `autoUpdate` timestamps are always added.
   */
  readonly update?: readonly K[]
}

export interface DedupeOptions<K extends string = string> {
  /** Attributes that make two rows duplicates. Rows with a null in any of them are never duplicates. */
  readonly by: readonly K[]
  /** Which primary key of a group stays. Default `'min'` (the oldest row for auto-increment and UUIDv7 keys). */
  readonly keep?: 'min' | 'max'
  /** Only count: nothing is written and `tag` is undefined. */
  readonly dryRun?: boolean
  /** Required on models without soft deletes: deletes the duplicates for good (a snapshot is kept for restoring). */
  readonly force?: boolean
  /**
   * With `force` on a model that has sensitive attributes (history `redact`, or names the logger treats as
   * secret such as `password` or `token`): the restore snapshot would hold those values in plain text in the
   * history table, so dedupe refuses unless this is `true`. Only set it when that table is as protected as the
   * model's own table.
   */
  readonly snapshotSensitive?: boolean
  /** Rows per write. Default 1000. */
  readonly chunkSize?: number
}

export interface DedupeResult {
  /** Groups of duplicates found. */
  readonly groups: number
  /** Rows removed (or that would be removed, on a dry run). */
  readonly removed: number
  /** Pass to `restoreDeduped(tag)`; undefined on a dry run. */
  readonly tag: string | undefined
}

/** What a `model_changes` entry records. */
export type HistoryEvent = 'create' | 'update' | 'delete' | 'restore' | 'upsert' | 'bulkUpdate' | 'bulkDelete' | 'dedupe' | 'restoreDeduped'

export interface HistoryOptions {
  /** Table the entries go to. Default `model_changes` (create it with `modelChangesMigration()`). */
  readonly table?: string
  /** A bulk write touching more rows than this records one summary entry instead of one per row. Default 1000. */
  readonly limit?: number
  /** Attributes whose values are stored as `[REDACTED]`. Secret-looking names (password, token, …) always are. */
  readonly redact?: readonly string[]
  /** Who is acting. Default: the actor core's `setActor()` stored on the request context. Return an id or `{ id, type }`. */
  readonly actor?: () => unknown
}

/** Relation declarations, used in field initializers: `posts = this.hasMany(() => Post)`. */
export interface RelationFactories {
  hasMany<T>(target: () => abstract new () => T, options?: HasManyOptions): HasMany<T>
  hasOne<T>(target: () => abstract new () => T, options?: HasManyOptions): HasOne<T>
  belongsTo<T>(target: () => abstract new () => T, options?: BelongsToOptions): BelongsTo<T>
  belongsToMany<T>(target: () => abstract new () => T, options?: BelongsToManyOptions): BelongsToMany<T>
}

export interface DefineOptions {
  /** Named connection from `config/database.ts`. */
  readonly connection?: string
  /**
   * Soft deletes: `true` uses a `deletedAt` attribute (add `deletedAt: col.timestamp().nullable()`),
   * or name another nullable timestamp attribute. Deleted rows are excluded from queries by default.
   */
  readonly softDeletes?: boolean | string
  /**
   * Change history: `true` (or options) records every changed column, old → new, with the actor, into
   * `model_changes`, for save/delete/restore, upserts and bulk `query().update()` / `delete()`. A failed history
   * write is logged as FCT_E121 and never fails the write.
   */
  readonly history?: boolean | HistoryOptions
  /**
   * Optimistic locking: the name of an integer attribute that counts saves (`version: 'lockVersion'`). An update
   * only applies when the row still holds the version that was read; otherwise it throws FCT_E149. Soft deletes
   * and restores are updates too. Hard deletes and bulk `query().update()` do not check the version.
   */
  readonly version?: string
  /** Automatic unique slugs, written on create (and on every save with `onUpdate`). */
  readonly slug?: SlugOptions
}

/** The `slug` model option. */
export interface SlugOptions {
  /** Attribute to slugify, or a function of the model's attributes. */
  readonly from: string | ((attributes: Readonly<Record<string, unknown>>) => string)
  /** Attribute that stores the slug; a `col.string()`. Default `slug`. */
  readonly column?: string
  /** Suffix `-2`, `-3`, … when taken within the scope. Default true. Add a unique index too: the check is not atomic. */
  readonly unique?: boolean
  /** Regenerate the slug on every save, not only on create. Default false. */
  readonly onUpdate?: boolean
  /** Longest slug in characters, suffix included. Default: the column's length. */
  readonly maxLength?: number
  /** Attributes that make uniqueness local, e.g. `['tenantId']`: the same slug may exist in another scope. */
  readonly scope?: readonly string[]
}

/** A `SlugOptions` checked against the model's columns. */
export interface ResolvedSlug {
  readonly from: SlugOptions['from']
  readonly column: string
  readonly unique: boolean
  readonly onUpdate: boolean
  readonly maxLength: number
  readonly scope: readonly string[]
}

/** A prune rule: which rows of a model to delete when the scheduled job runs. */
export interface PruneRule<M extends ModelCtor = ModelCtor> {
  readonly model: M
  /** The rows to delete, e.g. `(q) => q.where('createdAt', '<', cutoff)`. */
  readonly query: (query: ModelQuery<M>) => ModelQuery<M>
  /** Deletes for real even on a soft-deleting model. Default true (pruning is permanent). */
  readonly force?: boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// Factories and schema diff
// ─────────────────────────────────────────────────────────────────────────────

export interface FactoryContext {
  /** 1, 2, 3 … per factory. */
  readonly sequence: number
}

export interface Factory<M extends ModelCtor> {
  /** An unsaved instance. */
  make(overrides?: Partial<AttributesOf<M>>): InstanceType<M>
  create(overrides?: Partial<AttributesOf<M>>, client?: QueryClient): Promise<InstanceType<M>>
  createMany(count: number, overrides?: Partial<AttributesOf<M>>, client?: QueryClient): Promise<InstanceType<M>[]>
  /** A factory whose defaults are merged with `state`. */
  state(state: Partial<AttributesOf<M>>): Factory<M>
}

export interface SchemaDiff {
  /** Models whose table does not exist. */
  readonly createTables: readonly { readonly table: string; readonly columns: readonly (ColumnMeta & { readonly name: string })[] }[]
  /** Columns a model defines that the table lacks. */
  readonly addColumns: readonly { readonly table: string; readonly columns: readonly (ColumnMeta & { readonly name: string })[] }[]
  /** Columns the table has that no model defines; never dropped automatically. */
  readonly unknownColumns: readonly { readonly table: string; readonly columns: readonly string[] }[]
}

export interface OrmPluginOptions {
  /** Model classes for `fct make:migration --diff`, or a directory (relative to the app root) to import them from. Default `app/models`. */
  readonly models?: readonly ModelCtor[] | string
  /** Where generated migrations go, relative to the app root. Default `database/migrations`. */
  readonly migrations?: string
  /** `throw` (default outside production) or `log` (default in production) for unloaded relations. */
  readonly lazyLoading?: 'throw' | 'log'
  /** Rules for `fct model:prune`, made with `prunable()`; schedule that command. */
  readonly prune?: readonly PruneRule[]
}
