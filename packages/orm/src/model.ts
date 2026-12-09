import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { Logger, ValidationIssue } from '@factoria-js/core'
import { assertUpsertDialect, compileInsertIfAbsent, compileUpsert, hasOnConflict } from '@factoria-js/database'
import type { Database, DbValue, Dialect, Operator, QueryBuilder, QueryResult, Row } from '@factoria-js/database'
import { camelCase } from './columns.ts'
import { escapeLike, snakeCase } from '@factoria-js/support'
import { dedupeRows, restoreDedupedRows } from './dedupe.ts'
import { bulkEntries, changeEntry, historyOf, recordChanges, recordSummary, registerHistory, reportHistoryFailure, rowEntry } from './history.ts'
import type { ChangeEntry } from './history.ts'
import { blindIndexesOf, encryptedAttributes, encryptedOf, indexColumn, readColumn, refuse, registerEncrypted, seal, storedColumns } from './encryption.ts'
import { queryableOf } from './upsert.ts'
import { OrmRuntimeToken, scopedValue } from './runtime.ts'
import type { OrmRuntime } from './runtime.ts'
import { resolveSlug, uniqueSlug } from './slug.ts'
import { uuidv7 } from './uuid.ts'
import type {
  BelongsToManyOptions,
  BelongsToOptions,
  ColumnMeta,
  Columns,
  CursorPage,
  DedupeOptions,
  DedupeResult,
  DefineOptions,
  HasManyOptions,
  HistoryEvent,
  ModelBase,
  ModelCtor,
  ModelDefinition,
  ModelInstance,
  Page,
  QueryClient,
  ReencryptOptions,
  RelatedHandle,
  Scope,
  ScopeQuery,
  UpsertOptions,
} from './contracts.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Runtime configuration: where models find their database and how lazy loads behave.
// ─────────────────────────────────────────────────────────────────────────────

const moduleRuntime: OrmRuntime = { db: undefined, lazyLoading: 'throw', logger: undefined }

/**
 * The runtime of the running app's container when `orm()` booted there, else the module-level one that
 * `useDatabase()` sets (standalone use and tests outside `container.run()`).
 */
function activeRuntime(): OrmRuntime {
  return scopedValue(OrmRuntimeToken) ?? moduleRuntime
}

/**
 * Connects models to a database manager (the `orm()` plugin calls this on boot). Tests may call it
 * directly. `lazyLoading` decides what reading an unloaded relation does.
 */
export function useDatabase(db: Database | undefined, options: { readonly lazyLoading?: 'throw' | 'log'; readonly logger?: Logger } = {}): void {
  moduleRuntime.db = db
  moduleRuntime.lazyLoading = options.lazyLoading ?? 'throw'
  moduleRuntime.logger = options.logger
}

function clientFor(definition: ModelDefinition, client: QueryClient | undefined): QueryClient {
  if (client !== undefined) return client
  const runtime = activeRuntime()
  if (runtime.db === undefined) {
    throw new FactoriaError('FCT_E070', `Model "${definition.table}" has no database: register the orm() plugin, or call useDatabase(db) in tests.`)
  }
  return definition.connection === undefined ? runtime.db : runtime.db.connection(definition.connection)
}

// ─────────────────────────────────────────────────────────────────────────────
// Relations
// ─────────────────────────────────────────────────────────────────────────────

type RelationKind = 'hasMany' | 'hasOne' | 'belongsTo' | 'belongsToMany'

interface RelationSpec {
  readonly kind: RelationKind
  readonly target: () => ModelClass
  readonly options: HasManyOptions & BelongsToOptions & BelongsToManyOptions
}

/** Marker returned by `this.hasMany(...)` in a field initializer; replaced by an accessor in the constructor. */
class RelationMarker {
  readonly spec: RelationSpec
  constructor(spec: RelationSpec) {
    this.spec = spec
  }
}

interface ResolvedRelation {
  readonly name: string
  readonly kind: RelationKind
  readonly target: ModelClass
  /** Attribute on the model that owns the foreign value (parent side for has*, child for belongsTo). */
  readonly localKey: string
  /** Attribute on the other model. */
  readonly foreignKey: string
  readonly pivot?: { readonly table: string; readonly foreignPivotKey: string; readonly relatedPivotKey: string }
}

const relationSpecs = new WeakMap<ModelClass, Map<string, RelationSpec>>()

function resolveRelation(owner: ModelClass, name: string): ResolvedRelation {
  const spec = relationSpecs.get(owner)?.get(name) ?? discoverRelations(owner).get(name)
  if (spec === undefined) throw new FactoriaError('FCT_E082', `${owner.name} has no relation "${name}".`)
  const target = spec.target()
  const options = spec.options
  switch (spec.kind) {
    case 'hasMany':
    case 'hasOne':
      return { name, kind: spec.kind, target, localKey: options.localKey ?? owner.definition.primaryKey, foreignKey: options.foreignKey ?? `${camelCase(owner.name)}Id` }
    case 'belongsTo':
      return { name, kind: spec.kind, target, localKey: options.foreignKey ?? `${name}Id`, foreignKey: options.ownerKey ?? target.definition.primaryKey }
    case 'belongsToMany': {
      const pivot = options.pivot ?? [snakeCase(owner.name), snakeCase(target.name)].toSorted().join('_')
      return {
        name,
        kind: spec.kind,
        target,
        localKey: owner.definition.primaryKey,
        foreignKey: target.definition.primaryKey,
        pivot: { table: pivot, foreignPivotKey: options.foreignPivotKey ?? `${snakeCase(owner.name)}_id`, relatedPivotKey: options.relatedPivotKey ?? `${snakeCase(target.name)}_id` },
      }
    }
  }
}

/** Builds one throwaway instance to read the relation markers its field initializers declare. */
function discoverRelations(owner: ModelClass): Map<string, RelationSpec> {
  const known = relationSpecs.get(owner)
  if (known !== undefined) return known
  const found = new Map<string, RelationSpec>()
  relationSpecs.set(owner, found)
  // Constructing registers the markers through `adopt()`.
  void new owner()
  return found
}

// ─────────────────────────────────────────────────────────────────────────────
// Instances
// ─────────────────────────────────────────────────────────────────────────────

interface InstanceState {
  exists: boolean
  /** Attribute values as last read from or written to the database. */
  original: Record<string, unknown>
  /** Loaded relations. */
  relations: Map<string, unknown>
}

const states = new WeakMap<object, InstanceState>()

function stateOf(instance: object): InstanceState {
  const state = states.get(instance)
  if (state === undefined) throw new FactoriaError('FCT_E082', 'Not a model instance.')
  return state
}

type ModelClass = ModelCtor<ModelInstance & Record<string, unknown>> & { readonly name: string }

function lazyAccess(owner: ModelClass, name: string, kind: RelationKind): unknown {
  const message = `${owner.name}.${name} was read but not loaded. Add with('${name}') to the query, or await model.load('${name}').`
  const runtime = activeRuntime()
  if (runtime.lazyLoading === 'throw') throw new FactoriaError('FCT_E080', message, { meta: { model: owner.name, relation: name } })
  runtime.logger?.warn({ code: 'FCT_E080', model: owner.name, relation: name }, message)
  return kind === 'hasMany' || kind === 'belongsToMany' ? [] : null
}

/**
 * The base constructor returns this proxy. Subclass field initializers run after it, against the
 * proxy, so `posts = this.hasMany(() => Post)` arrives here as a property definition holding a
 * RelationMarker. The trap records the relation and installs an accessor that returns the loaded
 * value, or applies the lazy-loading rule. Every other property is defined normally.
 */
function instanceProxy(target: Record<string, unknown>, owner: ModelClass): Record<string, unknown> {
  return new Proxy(target, {
    defineProperty(object, property, descriptor) {
      if (typeof property === 'string' && descriptor.value instanceof RelationMarker) {
        const spec = descriptor.value.spec
        const specs = relationSpecs.get(owner) ?? new Map<string, RelationSpec>()
        relationSpecs.set(owner, specs)
        specs.set(property, spec)
        return Reflect.defineProperty(object, property, {
          configurable: true,
          enumerable: false,
          get: () => {
            const state = stateOf(object)
            return state.relations.has(property) ? state.relations.get(property) : lazyAccess(owner, property, spec.kind)
          },
          set: (value: unknown) => {
            stateOf(object).relations.set(property, value)
          },
        })
      }
      return Reflect.defineProperty(object, property, descriptor)
    },
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Attribute ⇄ column mapping
// ─────────────────────────────────────────────────────────────────────────────

function columnName(definition: ModelDefinition, attribute: string): string {
  const meta = definition.columns[attribute]
  if (meta === undefined) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${attribute}".`)
  return meta.column ?? snakeCase(attribute)
}

function toRow(definition: ModelDefinition, values: Record<string, unknown>): Record<string, DbValue> {
  const row: Record<string, DbValue> = {}
  for (const [attribute, value] of Object.entries(values)) {
    const column = columnName(definition, attribute)
    if (encryptedOf(definition, attribute) === undefined) {
      row[column] = value as DbValue
      continue
    }
    // Encrypted: the row gets the ciphertext; a deterministic column also gets its blind index (null when cleared).
    const sealed = seal(definition, attribute, value)
    row[column] = sealed.ciphertext
    if (encryptedOf(definition, attribute)?.deterministic === true) row[indexColumn(column)] = sealed.index
  }
  return row
}

function hydrate(owner: ModelClass, row: Row): ModelInstance & Record<string, unknown> {
  const instance = new owner()
  const state = stateOf(instance)
  for (const [attribute, meta] of Object.entries(owner.definition.columns)) {
    const name = meta.column ?? snakeCase(attribute)
    if (Object.hasOwn(row, name)) {
      const plain = readColumn(owner.definition, attribute, row[name])
      instance[attribute] = plain
      state.original[attribute] = plain
    }
  }
  state.exists = true
  return instance
}

function attributesOf(definition: ModelDefinition, instance: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const attribute of Object.keys(definition.columns)) if (instance[attribute] !== undefined) out[attribute] = instance[attribute]
  return out
}

/** Unique and foreign key violations become 422 field errors; others pass through. */
function constraintKind(error: unknown): 'unique' | 'foreign' | undefined {
  if (!isFactoriaError(error)) return undefined
  if (error.code === 'FCT_E083') return 'unique'
  if (error.code !== 'FCT_E071') return undefined
  const engineCode = String(error.meta.engineCode ?? '')
  const text = `${error.message} ${String(error.meta.constraint ?? '')}`.toLowerCase()
  if (engineCode === '23505' || engineCode === 'ER_DUP_ENTRY' || engineCode === '2067' || engineCode === '1555' || text.includes('unique constraint') || text.includes('duplicate')) return 'unique'
  if (engineCode === '23503' || engineCode.startsWith('ER_NO_REFERENCED_ROW') || engineCode === 'ER_ROW_IS_REFERENCED_2' || engineCode === '787' || text.includes('foreign key')) return 'foreign'
  return undefined
}

function mapConstraintError(definition: ModelDefinition, error: unknown, attempted: Record<string, unknown>): unknown {
  if (!isFactoriaError(error) || error.code !== 'FCT_E071') return error
  const kind = constraintKind(error)
  if (kind === undefined) return error
  const unique = kind === 'unique'
  const text = `${error.message} ${String(error.meta.constraint ?? '')}`.toLowerCase()
  // The field is the attribute whose column the engine names; else every attempted unique/fk attribute.
  const candidates = Object.entries(definition.columns).filter(([attribute, meta]) => attribute in attempted && (unique ? meta.unique || meta.primary : meta.references !== undefined))
  const named = candidates.filter(([attribute, meta]) => text.includes((meta.column ?? snakeCase(attribute)).toLowerCase()))
  const fields = (named.length > 0 ? named : candidates).map(([attribute]) => attribute)
  const issues: ValidationIssue[] = (fields.length > 0 ? fields : ['']).map((field) => ({
    pointer: field === '' ? '#/body' : `#/body/${field}`,
    detail: unique ? 'already taken' : 'refers to a record that does not exist or is still in use',
  }))
  return new FactoriaError(unique ? 'FCT_E083' : 'FCT_E084', unique ? 'A value must be unique.' : 'A related record is missing.', { cause: error, issues, meta: { table: definition.table, fields } })
}

function assertPlainObject(value: unknown, where: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FactoriaError('FCT_E081', `${where} expects an object of attributes, got ${value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value}.`)
  }
}

/** Copies only known, non-generated attributes from checked input. */
function assign(definition: ModelDefinition, instance: Record<string, unknown>, input: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(definition.columns, key)) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${key}".`)
    instance[key] = value
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Queries
// ─────────────────────────────────────────────────────────────────────────────

type Step = (builder: QueryBuilder, dialect: Dialect) => QueryBuilder

/** Steps that add WHERE conditions, as opposed to ordering, limits and joins. */
const CONDITION_STEPS = new WeakSet<Step>()

/** Which rows a soft-deleting model's query sees. */
type TrashedMode = 'exclude' | 'with' | 'only'

class Query {
  readonly #owner: ModelClass
  readonly #client: QueryClient | undefined
  readonly #steps: readonly Step[]
  readonly #with: readonly string[]
  readonly #trashed: TrashedMode

  constructor(owner: ModelClass, client: QueryClient | undefined, steps: readonly Step[] = [], relations: readonly string[] = [], trashed: TrashedMode = 'exclude') {
    this.#owner = owner
    this.#client = client
    this.#steps = steps
    this.#with = relations
    this.#trashed = trashed
  }

  #add(step: Step): Query {
    return new Query(this.#owner, this.#client, [...this.#steps, step], this.#with, this.#trashed)
  }

  /** A WHERE step: grouped under the soft-delete filter. */
  #condition(step: Step): Query {
    CONDITION_STEPS.add(step)
    return this.#add(step)
  }

  withTrashed(): Query {
    return new Query(this.#owner, this.#client, this.#steps, this.#with, 'with')
  }

  onlyTrashed(): Query {
    return new Query(this.#owner, this.#client, this.#steps, this.#with, 'only')
  }

  /**
   * Selects only the named attributes. The primary key and the version column are always included, because
   * hydration needs them. Encrypted attributes are selected as stored and decrypted on read.
   */
  select(...attributes: readonly string[]): Query {
    const definition = this.#owner.definition
    const names = [...new Set([definition.primaryKey, ...(definition.version === undefined ? [] : [definition.version]), ...attributes])]
    const columns = names.map((attribute) => columnName(definition, attribute))
    return this.#add((b) => b.select(...columns))
  }

  #column(attribute: string): string {
    return columnName(this.#owner.definition, attribute)
  }

  #builder(): QueryBuilder {
    const definition = this.#owner.definition
    const client = clientFor(definition, this.#client)
    let builder = client.from(definition.table)
    if (definition.softDeletes !== undefined && this.#trashed !== 'with') {
      // The filter comes first and the user's conditions follow inside one group, so an orWhere()
      // cannot reach deleted rows: `deleted_at is null and (a = ? or b = ?)`.
      const column = columnName(definition, definition.softDeletes)
      builder = this.#trashed === 'only' ? builder.whereNotNull(column) : builder.whereNull(column)
      const conditions = this.#steps.filter((step) => CONDITION_STEPS.has(step))
      const others = this.#steps.filter((step) => !CONDITION_STEPS.has(step))
      if (conditions.length > 0) builder = builder.whereGroup((group) => conditions.reduce((current, step) => step(current, client.dialect), group))
      for (const step of others) builder = step(builder, client.dialect)
      return builder
    }
    for (const step of this.#steps) builder = step(builder, client.dialect)
    return builder
  }

  where(attribute: string, operatorOrValue: unknown, value?: unknown): Query {
    const definition = this.#owner.definition
    if (encryptedOf(definition, attribute) !== undefined) {
      if (arguments.length >= 3 && operatorOrValue !== '=') refuse(definition, attribute, `operator "${String(operatorOrValue)}" is not supported (only "=" and equality through where(${attribute}, value))`)
      return this.whereIn(attribute, [arguments.length >= 3 ? value : operatorOrValue])
    }
    const column = this.#column(attribute)
    return value === undefined && arguments.length < 3 ? this.#condition((b) => b.where(column, operatorOrValue as DbValue)) : this.#condition((b) => b.where(column, operatorOrValue as Operator, value as DbValue))
  }

  orWhere(attribute: string, operatorOrValue: unknown, value?: unknown): Query {
    if (encryptedOf(this.#owner.definition, attribute) !== undefined) refuse(this.#owner.definition, attribute, 'orWhere() is not supported; use where() or whereIn() on a deterministic column')
    const column = this.#column(attribute)
    return value === undefined && arguments.length < 3 ? this.#condition((b) => b.orWhere(column, operatorOrValue as DbValue)) : this.#condition((b) => b.orWhere(column, operatorOrValue as Operator, value as DbValue))
  }

  whereIn(attribute: string, values: readonly unknown[]): Query {
    const definition = this.#owner.definition
    const option = encryptedOf(definition, attribute)
    if (option !== undefined) {
      if (option.deterministic !== true) refuse(definition, attribute, 'search needs a deterministic column: declare it col.encrypted({ deterministic: true })')
      // Every key's index of every value, so rows written under a previous APP_PREVIOUS_KEYS entry still match.
      const indexes = values.flatMap((value) => blindIndexesOf(definition, attribute, value))
      const column = indexColumn(this.#column(attribute))
      return this.#condition((b) => b.whereIn(column, indexes as DbValue[]))
    }
    const column = this.#column(attribute)
    return this.#condition((b) => b.whereIn(column, values as DbValue[]))
  }

  whereNotIn(attribute: string, values: readonly unknown[]): Query {
    if (encryptedOf(this.#owner.definition, attribute) !== undefined) refuse(this.#owner.definition, attribute, 'whereNotIn() is not supported on an encrypted column')
    const column = this.#column(attribute)
    return this.#condition((b) => b.whereNotIn(column, values as DbValue[]))
  }

  /**
   * Matches text literally: `%`, `_` and `!` in `text` match themselves, never as LIKE wildcards. `mode` picks
   * where the text may sit in the value. Refused on encrypted columns with FCT_E024.
   */
  whereContains(attribute: string, text: string, options: { readonly mode?: 'contains' | 'startsWith' | 'endsWith' } = {}): Query {
    const definition = this.#owner.definition
    if (encryptedOf(definition, attribute) !== undefined) refuse(definition, attribute, 'whereContains() (LIKE search) is not supported on an encrypted column')
    if (typeof text !== 'string') throw new FactoriaError('FCT_E024', `${definition.table}.whereContains() needs a string, not ${typeof text}.`)
    const escaped = escapeLike(text)
    const mode = options.mode ?? 'contains'
    const pattern = mode === 'startsWith' ? `${escaped}%` : mode === 'endsWith' ? `%${escaped}` : `%${escaped}%`
    const column = this.#column(attribute)
    return this.#condition((b, dialect) => b.whereRaw(`${dialect.quoteIdentifier(column)} like ? escape '!'`, [pattern]))
  }

  whereNull(attribute: string): Query {
    const column = this.#column(attribute)
    return this.#condition((b) => b.whereNull(column))
  }

  whereNotNull(attribute: string): Query {
    const column = this.#column(attribute)
    return this.#condition((b) => b.whereNotNull(column))
  }

  whereBetween(attribute: string, range: readonly [unknown, unknown]): Query {
    if (encryptedOf(this.#owner.definition, attribute) !== undefined) refuse(this.#owner.definition, attribute, 'whereBetween() (ranges) is not supported on an encrypted column')
    const column = this.#column(attribute)
    return this.#condition((b) => b.whereBetween(column, range as [DbValue, DbValue]))
  }

  orderBy(attribute: string, direction: 'asc' | 'desc' = 'asc'): Query {
    if (encryptedOf(this.#owner.definition, attribute) !== undefined) refuse(this.#owner.definition, attribute, 'orderBy() is not supported: ciphertext has no useful order')
    const column = this.#column(attribute)
    return this.#add((b) => b.orderBy(column, direction))
  }

  /** Rows whose attribute appears in the pivot rows for `key` (belongsToMany). */
  whereInPivot(attribute: string, pivot: NonNullable<ResolvedRelation['pivot']>, key: DbValue): Query {
    const column = this.#column(attribute)
    return this.#condition((b, dialect) => {
      const q = (name: string): string => dialect.quoteIdentifier(name)
      return b.whereRaw(`${q(column)} in (select ${q(pivot.relatedPivotKey)} from ${q(pivot.table)} where ${q(pivot.foreignPivotKey)} = ?)`, [key])
    })
  }

  limit(count: number): Query {
    return this.#add((b) => b.limit(count))
  }

  offset(count: number): Query {
    return this.#add((b) => b.offset(count))
  }

  with(...relations: readonly string[]): Query {
    for (const path of relations) resolveRelation(this.#owner, path.split('.')[0]!)
    return new Query(this.#owner, this.#client, this.#steps, [...this.#with, ...relations], this.#trashed)
  }

  apply(scope: Scope<unknown>): Query {
    return scope['~scope'](this as unknown as ScopeQuery<unknown>) as unknown as Query
  }

  async #hydrate(rows: readonly Row[]): Promise<(ModelInstance & Record<string, unknown>)[]> {
    const models = rows.map((row) => hydrate(this.#owner, row))
    await eagerLoad(this.#owner, models, this.#with, this.#client)
    return models
  }

  async get(): Promise<(ModelInstance & Record<string, unknown>)[]> {
    return this.#hydrate(await this.#builder().get())
  }

  /**
   * Like `first()`, but sees rows committed after the caller's transaction started: on MySQL/MariaDB a
   * plain read inside REPEATABLE READ keeps its snapshot, so the re-read after a lost insert race is a locking read.
   */
  async latestFirst(): Promise<(ModelInstance & Record<string, unknown>) | undefined> {
    const client = clientFor(this.#owner.definition, this.#client)
    if (client.dialect.name !== 'mysql') return this.first()
    const { sql, bindings } = this.#builder().limit(1).toSQL()
    const result = await queryableOf(client, `${this.#owner.name}.firstOrCreate()`).query(`${sql} lock in share mode`, bindings)
    const row = result.rows[0]
    return row === undefined ? undefined : (await this.#hydrate([row]))[0]
  }

  async first(): Promise<(ModelInstance & Record<string, unknown>) | undefined> {
    const row = await this.#builder().first()
    return row === undefined ? undefined : (await this.#hydrate([row]))[0]
  }

  async firstOrFail(): Promise<ModelInstance & Record<string, unknown>> {
    const found = await this.first()
    if (found === undefined) throw new FactoriaError('FCT_E073', `No ${this.#owner.name} matches the query.`, { expose: true })
    return found
  }

  count(): Promise<number> {
    return this.#builder().count()
  }

  async paginate(page: number, perPage: number): Promise<Page<ModelInstance & Record<string, unknown>>> {
    const result = await this.#builder().paginate(page, perPage)
    return { ...result, data: await this.#hydrate(result.data) }
  }

  async cursorPaginate(perPage: number, cursor?: string | null): Promise<CursorPage<ModelInstance & Record<string, unknown>>> {
    const result = await this.#builder().cursorPaginate(perPage, cursor)
    return { next: result.next, data: await this.#hydrate(result.data) }
  }

  update(values: Record<string, unknown>): Promise<number> {
    const definition = this.#owner.definition
    return this.#tracked('bulkUpdate', Object.keys(values), values, () => this.#builder().update(toRow(definition, values)))
  }

  delete(): Promise<number> {
    const definition = this.#owner.definition
    if (definition.softDeletes !== undefined) {
      const values = { [definition.softDeletes]: Temporal.Now.instant() }
      return this.#tracked('bulkDelete', [definition.softDeletes], values, () => this.#builder().update(toRow(definition, values)))
    }
    return this.#tracked('bulkDelete', Object.keys(definition.columns), undefined, () => this.#builder().delete())
  }

  /** Permanent delete, also on soft-deleting models (used by pruning). */
  forceDelete(): Promise<number> {
    return this.#tracked('bulkDelete', Object.keys(this.#owner.definition.columns), undefined, () => this.#builder().delete())
  }

  /**
   * Runs a bulk write; with history on, reads the affected rows' old values first, in keyset chunks by
   * primary key, or records one summary entry when more than the limit match. History never fails the write.
   */
  async #tracked(event: HistoryEvent, attributes: readonly string[], values: Readonly<Record<string, unknown>> | undefined, run: () => Promise<number>): Promise<number> {
    const definition = this.#owner.definition
    const history = historyOf(definition)
    if (history === undefined) return run()
    const client = clientFor(definition, this.#client)
    const logger = activeRuntime().logger
    let before: Row[] | undefined
    try {
      before = await this.#readBefore(history.limit)
    } catch (error) {
      reportHistoryFailure(definition, error, logger)
    }
    const affected = await run()
    if (before === undefined) await recordSummary(client, definition, event, affected, values, logger)
    else await recordChanges(client, definition, event, bulkEntries(definition, attributes, before, values), logger)
    return affected
  }

  /** The rows a bulk write will touch, or undefined when there are more than `limit`. */
  async #readBefore(limit: number): Promise<Row[] | undefined> {
    const definition = this.#owner.definition
    const pk = columnName(definition, definition.primaryKey)
    const rows: Row[] = []
    let cursor: string | null | undefined
    do {
      const size = Math.min(BULK_CHUNK, limit + 1 - rows.length)
      if (size <= 0) return undefined
      const page = await this.#builder().orderBy(pk).cursorPaginate(size, cursor)
      rows.push(...page.data)
      cursor = page.next
    } while (cursor !== null)
    return rows.length > limit ? undefined : rows
  }

  /** Keyset pages by primary key, so rows added or deleted while iterating are never repeated. */
  async *each(size = 500): AsyncGenerator<ModelInstance & Record<string, unknown>> {
    const pk = this.#owner.definition.primaryKey
    let cursor: string | null | undefined
    do {
      const page = await this.orderBy(pk).cursorPaginate(size, cursor)
      yield* page.data
      cursor = page.next
    } while (cursor !== null)
  }
}

/** Loads `paths` for `models` with one query per relation level (no N+1). */
async function eagerLoad(owner: ModelClass, models: readonly (ModelInstance & Record<string, unknown>)[], paths: readonly string[], client: QueryClient | undefined): Promise<void> {
  if (models.length === 0 || paths.length === 0) return
  const byRelation = new Map<string, string[]>()
  for (const path of paths) {
    const [head, ...rest] = path.split('.')
    const nested = byRelation.get(head!) ?? []
    if (rest.length > 0) nested.push(rest.join('.'))
    byRelation.set(head!, nested)
  }
  for (const [name, nested] of byRelation) {
    const relation = resolveRelation(owner, name)
    const target = relation.target
    const keys = [...new Set(models.map((model) => model[relation.localKey]).filter((value) => value !== null && value !== undefined))] as DbValue[]
    let related: (ModelInstance & Record<string, unknown>)[] = []
    let pivotRows: readonly Row[] = []
    if (keys.length > 0) {
      if (relation.kind === 'belongsToMany') {
        const pivot = relation.pivot!
        pivotRows = await clientFor(owner.definition, client).from(pivot.table).whereIn(pivot.foreignPivotKey, keys).get()
        const relatedIds = [...new Set(pivotRows.map((row) => row[pivot.relatedPivotKey]))] as DbValue[]
        related = relatedIds.length === 0 ? [] : await new Query(target, client).whereIn(relation.foreignKey, relatedIds).with(...nested).get()
      } else {
        related = await new Query(target, client).whereIn(relation.foreignKey, keys).with(...nested).get()
      }
    }
    for (const model of models) {
      const key = model[relation.localKey]
      let value: unknown
      if (relation.kind === 'belongsToMany') {
        const pivot = relation.pivot!
        const ids = new Set(pivotRows.filter((row) => sameKey(row[pivot.foreignPivotKey], key)).map((row) => String(row[pivot.relatedPivotKey])))
        value = related.filter((candidate) => ids.has(String(candidate[relation.foreignKey])))
      } else {
        const matches = related.filter((candidate) => sameKey(candidate[relation.foreignKey], key))
        value = relation.kind === 'hasMany' ? matches : (matches[0] ?? null)
      }
      stateOf(model).relations.set(name, value)
    }
  }
}

/** Keys compare across number/bigint/string representations (drivers differ). */
function sameKey(a: unknown, b: unknown): boolean {
  return a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b)
}

// ─────────────────────────────────────────────────────────────────────────────
// Model.define
// ─────────────────────────────────────────────────────────────────────────────

const RESERVED: ReadonlySet<string> = new Set(['forceDelete', 'restore', '$trashed', 'save', 'delete', 'refresh', 'load', 'merge', 'related', 'toJSON', '$exists', 'hasMany', 'hasOne', 'belongsTo', 'belongsToMany', 'constructor'])

/** Rows per keyset page when a bulk write reads old values for its history. */
const BULK_CHUNK = 1000

/** The history event of the next save() of an instance, when it is not a plain create/update. */
const pendingEvent = new WeakMap<object, HistoryEvent>()

/** Deletes an instance's row by primary key (forceDelete, and delete without soft deletes). */
async function deleteRow(instance: ModelInstance, client: QueryClient | undefined): Promise<void> {
  const owner = instance.constructor as unknown as ModelClass
  const definition = owner.definition
  const self = instance as unknown as Record<string, unknown>
  const state = stateOf(instance)
  const pk = definition.primaryKey
  const db = clientFor(definition, client)
  try {
    await db.from(definition.table).where(columnName(definition, pk), self[pk] as DbValue).delete()
  } catch (error) {
    throw mapConstraintError(definition, error, { [pk]: self[pk] })
  }
  state.exists = false
  if (historyOf(definition) !== undefined) await recordChanges(db, definition, 'delete', [changeEntry(definition, self[pk], state.original, {})], activeRuntime().logger)
}

// ─────────────────────────────────────────────────────────────────────────────
// Upsert, firstOrCreate, updateOrCreate
// ─────────────────────────────────────────────────────────────────────────────

/** Fills generated values (timestamps, UUIDv7) of a row about to be inserted. */
function withGenerated(definition: ModelDefinition, values: Record<string, unknown>, now: Temporal.Instant): Record<string, unknown> {
  const out = { ...values }
  for (const [attribute, meta] of Object.entries(definition.columns)) {
    if (out[attribute] !== undefined) continue
    if (meta.generated === 'createdAt' || meta.generated === 'updatedAt') out[attribute] = now
    else if (meta.generated === 'uuidv7') out[attribute] = uuidv7()
  }
  return out
}

/** One bound value as the row-key text upsert history uses to find a row again. */
function keyText(value: unknown): string {
  return JSON.stringify(serialize(value ?? null))
}

/**
 * Rewrites every encrypted value under the current key. Rows are read with every key the app accepts, so a row
 * written under an old key decrypts; each is sealed again with the current key and saved by primary key. Rows are
 * not versioned and write no history, since their plaintext is unchanged. Trashed rows are included.
 */
async function reencryptRows(owner: ModelClass, options: ReencryptOptions, client: QueryClient | undefined): Promise<number> {
  const definition = owner.definition
  const attributes = encryptedAttributes(definition)
  if (attributes.length === 0) throw new FactoriaError('FCT_E024', `${owner.name}.reencrypt() needs a model with encrypted columns; ${definition.table} has none.`)
  const size = options.batchSize ?? 500
  if (!Number.isInteger(size) || size < 1) throw new FactoriaError('FCT_E024', `${owner.name}.reencrypt() batchSize must be a positive integer, got ${String(size)}.`)
  const db = clientFor(definition, client)
  const pk = definition.primaryKey
  const pkColumn = columnName(definition, pk)
  const runner = queryableOf(db, `${owner.name}.reencrypt()`)
  let count = 0
  let cursor: string | null | undefined
  do {
    // Raw rows, not hydrated instances: hydration already decrypts, and the ciphertext is what gets rewritten.
    const page = await db.from(definition.table).orderBy(pkColumn).cursorPaginate(size, cursor)
    for (const row of page.data as Row[]) {
      const pairs = attributes.flatMap((attribute) => storedColumns(definition, attribute, readColumn(definition, attribute, row[columnName(definition, attribute)])) as Array<[string, DbValue]>)
      const sets = pairs.map(([column], index) => `${db.dialect.quoteIdentifier(column)} = ${db.dialect.placeholder(index)}`).join(', ')
      const where = db.dialect.placeholder(pairs.length)
      await runner.query(`update ${db.dialect.quoteIdentifier(definition.table)} set ${sets} where ${db.dialect.quoteIdentifier(pkColumn)} = ${where}`, [...pairs.map(([, value]) => value), row[pkColumn] as DbValue])
      count += 1
    }
    cursor = page.next
  } while (cursor !== null)
  return count
}

async function upsertRows(owner: ModelClass, rows: readonly unknown[], options: UpsertOptions, client: QueryClient | undefined): Promise<number> {
  const definition = owner.definition
  if (!Array.isArray(rows)) throw new FactoriaError('FCT_E081', `${owner.name}.upsert() expects an array of rows.`)
  if (rows.length === 0) return 0
  const db = clientFor(definition, client)
  assertUpsertDialect(db.dialect)
  if (options.uniqueBy.length === 0) throw new FactoriaError('FCT_E082', `${owner.name}.upsert() needs at least one uniqueBy attribute.`)
  const now = Temporal.Now.instant()
  const prepared = rows.map((row, index) => {
    assertPlainObject(row, `${owner.name}.upsert() row ${index}`)
    for (const key of Object.keys(row)) if (!Object.hasOwn(definition.columns, key)) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${key}".`)
    return withGenerated(definition, row, now)
  })
  const attributes = Object.keys(prepared[0]!)
  for (const [index, row] of prepared.entries()) {
    const keys = Object.keys(row)
    if (keys.length !== attributes.length || keys.some((key) => !attributes.includes(key))) throw new FactoriaError('FCT_E082', `${owner.name}.upsert(): row ${index} has other attributes than row 0; every row needs the same ones.`)
  }
  for (const attribute of options.uniqueBy) {
    if (!attributes.includes(attribute)) throw new FactoriaError('FCT_E082', `${owner.name}.upsert(): uniqueBy "${attribute}" is missing from the rows.`)
  }
  const pk = definition.primaryKey
  const keep = new Set([...options.uniqueBy, pk])
  // The key columns are equal on a conflict, and leaving them out keeps MySQL's per-column guard (which
  // reads them, left to right) seeing the old values.
  const updated = options.update === undefined
    ? attributes.filter((attribute) => !keep.has(attribute) && definition.columns[attribute]?.generated !== 'createdAt')
    : options.update.filter((attribute) => !options.uniqueBy.includes(attribute))
  for (const attribute of updated) if (!attributes.includes(attribute)) throw new FactoriaError('FCT_E082', `${owner.name}.upsert(): update "${attribute}" is missing from the rows.`)
  // A touched row gets a new updatedAt, as save() does; `update: []` leaves existing rows untouched.
  if (updated.length > 0) for (const [attribute, meta] of Object.entries(definition.columns)) if (meta.generated === 'updatedAt' && attributes.includes(attribute) && !updated.includes(attribute)) updated.push(attribute)

  // Encrypted attributes expand to their ciphertext and blind-index columns; the value lists below match this order.
  const stored = (row: Record<string, unknown>): Array<[string, DbValue]> => attributes.flatMap((attribute) => storedColumns(definition, attribute, row[attribute]) as Array<[string, DbValue]>)
  const columns = stored(prepared[0]!).map(([column]) => column)
  const uniqueColumns = options.uniqueBy.map((attribute) => columnName(definition, attribute))
  const updateColumns = updated.map((attribute) => columnName(definition, attribute))
  const tracked = historyOf(definition) !== undefined
  const runner = queryableOf(db, `${owner.name}.upsert()`)
  let affected = 0
  for (let start = 0; start < prepared.length; start += UPSERT_CHUNK) {
    const batch = prepared.slice(start, start + UPSERT_CHUNK)
    const before = tracked ? await rowsByKey(db, definition, uniqueColumns, batch.map((row) => options.uniqueBy.map((attribute) => row[attribute] as DbValue))) : undefined
    const { sql, bindings } = compileUpsert(db.dialect, definition.table, columns, batch.map((row) => stored(row).map(([, value]) => value)), uniqueColumns, updateColumns)
    let result: QueryResult
    try {
      result = await runner.query(sql, bindings)
    } catch (error) {
      throw mapConstraintError(definition, error, batch[0]!)
    }
    affected += result.rowCount
    if (before !== undefined) {
      const after = await rowsByKey(db, definition, uniqueColumns, batch.map((row) => options.uniqueBy.map((attribute) => row[attribute] as DbValue)))
      const entries: ChangeEntry[] = []
      for (const [key, row] of after ?? []) entries.push(rowEntry(definition, Object.keys(definition.columns), before.get(key), row))
      await recordChanges(db, definition, 'upsert', entries, activeRuntime().logger)
    }
  }
  return affected
}

/** Rows per upsert statement (keeps the bindings under every engine's parameter limit). */
const UPSERT_CHUNK = 500

/**
 * Rows matching any of `keys` on `columns`, by their key text, for upsert history. A failure is a history
 * failure: it is logged and undefined is returned, so the batch is written without history.
 */
async function rowsByKey(db: QueryClient, definition: ModelDefinition, columns: readonly string[], keys: readonly (readonly DbValue[])[]): Promise<Map<string, Row> | undefined> {
  try {
    const q = (name: string): string => db.dialect.quoteIdentifier(name)
    const bindings: DbValue[] = []
    const groups = keys.map((key) => `(${columns.map((column, index) => {
      const value = key[index] ?? null
      if (value === null) return `${q(column)} is null`
      bindings.push(value)
      return `${q(column)} = ?`
    }).join(' and ')})`)
    const found = new Map<string, Row>()
    for (const row of await db.from(definition.table).whereRaw(groups.join(' or '), bindings).get()) found.set(columns.map((column) => keyText(row[column])).join('|'), row)
    return found
  } catch (error) {
    reportHistoryFailure(definition, error, activeRuntime().logger)
    return undefined
  }
}

/** Every attribute of `lookup` as a WHERE on the model query (casts and soft deletes apply as in `where()`). */
function lookupQuery(owner: ModelClass, lookup: Readonly<Record<string, unknown>>, client: QueryClient | undefined, trashed: boolean): Query {
  let query = new Query(owner, client)
  if (trashed) query = query.withTrashed()
  for (const [attribute, value] of Object.entries(lookup)) query = value === null ? query.whereNull(attribute) : query.where(attribute, value)
  return query
}

function conflict(owner: ModelClass, lookup: Readonly<Record<string, unknown>>, reason: string, cause?: unknown): FactoriaError {
  const unique = Object.entries(owner.definition.columns).filter(([, meta]) => meta.unique || meta.primary).map(([attribute]) => attribute)
  return new FactoriaError('FCT_E120', `${owner.name}: ${reason} The lookup was ${JSON.stringify(Object.keys(lookup))}; unique attributes are ${JSON.stringify(unique)}.`, {
    ...(cause === undefined ? {} : { cause }),
    meta: { table: owner.definition.table, lookup: Object.keys(lookup) },
  })
}

/**
 * Inserts lookup + values unless a row with the same unique key exists. Returns the new instance, or
 * undefined when the insert lost a race (or collided): the caller re-reads with the lookup.
 *  - PostgreSQL/SQLite: `insert … on conflict do nothing`, so no error is raised and an open transaction is not aborted.
 *  - MySQL/MariaDB and any other engine: a plain INSERT; a unique violation (FCT_E083) means "exists".
 */
async function insertIfAbsent(owner: ModelClass, input: Record<string, unknown>, client: QueryClient | undefined): Promise<(ModelInstance & Record<string, unknown>) | undefined> {
  const definition = owner.definition
  const db = clientFor(definition, client)
  if (!hasOnConflict(db.dialect)) {
    const instance = new owner() as ModelInstance & Record<string, unknown>
    assign(definition, instance, input)
    try {
      return await instance.save(client)
    } catch (error) {
      if (constraintKind(error) === 'unique') return undefined
      throw error
    }
  }
  const values = withGenerated(definition, input, Temporal.Now.instant())
  const attributes = Object.keys(values)
  const storedPairs = attributes.flatMap((attribute) => storedColumns(definition, attribute, values[attribute]) as Array<[string, DbValue]>)
  const { sql, bindings } = compileInsertIfAbsent(db.dialect, definition.table, storedPairs.map(([column]) => column), storedPairs.map(([, value]) => value))
  let result: QueryResult
  try {
    result = await queryableOf(db, `${owner.name}.firstOrCreate()`).query(sql, bindings)
  } catch (error) {
    // PostgreSQL under REPEATABLE READ / SERIALIZABLE: a concurrent insert of the same key cannot be seen by this
    // snapshot, so the engine aborts with 40001 and the caller's transaction is lost. Say so instead of a raw FCT_E071.
    if (isFactoriaError(error) && error.code === 'FCT_E071' && String(error.meta.engineCode ?? '') === '40001') {
      throw new FactoriaError('FCT_E120', `${owner.name}.firstOrCreate() lost a race inside a REPEATABLE READ or SERIALIZABLE transaction: another transaction inserted the same key. Retry the whole transaction (the engine rolled it back), or run firstOrCreate() under READ COMMITTED.`, {
        cause: error,
        meta: { table: definition.table, retryable: true },
      })
    }
    throw mapConstraintError(definition, error, values)
  }
  const row = result.rows[0]
  if (row === undefined) return undefined
  const instance = hydrate(owner, row)
  if (historyOf(definition) !== undefined) await recordChanges(db, definition, 'create', [changeEntry(definition, instance[definition.primaryKey], {}, stateOf(instance).original)], activeRuntime().logger)
  return instance
}

/** Race-safe find-or-insert; `created` tells whether this call inserted the row. */
async function findOrInsert(owner: ModelClass, lookup: unknown, values: unknown, client: QueryClient | undefined): Promise<{ readonly instance: ModelInstance & Record<string, unknown>; readonly created: boolean }> {
  assertPlainObject(lookup, `${owner.name}.firstOrCreate()`)
  if (values !== undefined) assertPlainObject(values, `${owner.name}.firstOrCreate() values`)
  if (Object.keys(lookup).length === 0) throw new FactoriaError('FCT_E082', `${owner.name}.firstOrCreate() needs at least one lookup attribute.`)
  for (const key of [...Object.keys(lookup), ...Object.keys(values ?? {})]) {
    if (!Object.hasOwn(owner.definition.columns, key)) throw new FactoriaError('FCT_E082', `${owner.definition.table} has no attribute "${key}".`)
  }
  const found = await lookupQuery(owner, lookup, client, false).first()
  if (found !== undefined) return { instance: found, created: false }
  const inserted = await insertIfAbsent(owner, { ...values, ...lookup }, client)
  if (inserted !== undefined) return { instance: inserted, created: true }
  // Lost the race (or collided). The re-read filters on every lookup attribute in SQL (so the engine's own
  // comparison and collation decide), hence a row found here matches the whole lookup and may be reused.
  const winner = await lookupQuery(owner, lookup, client, false).latestFirst()
  if (winner !== undefined) return { instance: winner, created: false }
  const trashed = owner.definition.softDeletes === undefined ? undefined : await lookupQuery(owner, lookup, client, true).onlyTrashed().latestFirst()
  if (trashed !== undefined) throw conflict(owner, lookup, 'a soft-deleted row matches the lookup and holds its unique key; restore() it or delete it for good first.')
  throw conflict(owner, lookup, 'a unique key of the new row is already held by a row that does not match the lookup, so it was neither reused nor overwritten.')
}

function defineModel<const C extends Columns>(table: string, columns: C, options: DefineOptions = {}): ModelBase<C> {
  const metas: Record<string, ColumnMeta> = {}
  for (const [attribute, column] of Object.entries(columns)) {
    if (RESERVED.has(attribute)) throw new FactoriaError('FCT_E082', `"${attribute}" is reserved on models; rename the attribute (keep the column name with .column('${attribute}')).`)
    metas[attribute] = column.meta
  }
  const primaries = Object.entries(metas).filter(([, meta]) => meta.primary)
  if (primaries.length !== 1) throw new FactoriaError('FCT_E082', `Model "${table}" needs exactly one primary key column (col.increments() or col.uuid().primary()), found ${primaries.length}.`)
  const softDeletes = options.softDeletes === true ? 'deletedAt' : options.softDeletes === false || options.softDeletes === undefined ? undefined : options.softDeletes
  if (softDeletes !== undefined && (metas[softDeletes] === undefined || !metas[softDeletes].nullable)) {
    throw new FactoriaError('FCT_E082', `Model "${table}" soft-deletes with "${softDeletes}": add ${softDeletes}: col.timestamp().nullable() to its columns.`)
  }
  const versionMeta = options.version === undefined ? undefined : metas[options.version]
  if (options.version !== undefined && (versionMeta === undefined || (versionMeta.type !== 'integer' && versionMeta.type !== 'bigInteger'))) {
    throw new FactoriaError('FCT_E082', `Model "${table}" locks with version "${options.version}": add it as col.integer() (or col.bigInteger()).`)
  }
  const slug = options.slug === undefined ? undefined : resolveSlug(table, metas, options.slug)
  const definition: ModelDefinition = Object.freeze({ table, connection: options.connection, columns: Object.freeze(metas), primaryKey: primaries[0]![0], softDeletes, version: options.version, slug })

  class Base {
    static readonly definition = definition

    constructor() {
      const state: InstanceState = { exists: false, original: {}, relations: new Map() }
      const proxy = instanceProxy(this as unknown as Record<string, unknown>, new.target as unknown as ModelClass)
      // Methods run with `this` = proxy, the relation accessors with the target: both map to one state.
      states.set(this, state)
      states.set(proxy, state)
      return proxy as unknown as Base
    }

    get $exists(): boolean {
      return stateOf(this).exists
    }

    hasMany(target: () => ModelClass, relationOptions: HasManyOptions = {}): unknown {
      return new RelationMarker({ kind: 'hasMany', target, options: relationOptions })
    }

    hasOne(target: () => ModelClass, relationOptions: HasManyOptions = {}): unknown {
      return new RelationMarker({ kind: 'hasOne', target, options: relationOptions })
    }

    belongsTo(target: () => ModelClass, relationOptions: BelongsToOptions = {}): unknown {
      return new RelationMarker({ kind: 'belongsTo', target, options: relationOptions })
    }

    belongsToMany(target: () => ModelClass, relationOptions: BelongsToManyOptions = {}): unknown {
      return new RelationMarker({ kind: 'belongsToMany', target, options: relationOptions })
    }

    async save(client?: QueryClient): Promise<this> {
      const self = this as unknown as Record<string, unknown>
      const state = stateOf(this)
      const db = clientFor(definition, client)
      const now = Temporal.Now.instant()
      for (const [attribute, meta] of Object.entries(definition.columns)) {
        if (meta.generated === 'updatedAt' || (meta.generated === 'createdAt' && !state.exists && self[attribute] === undefined)) self[attribute] = now
        if (!state.exists && meta.generated === 'uuidv7' && self[attribute] === undefined) self[attribute] = uuidv7()
      }
      const pk = definition.primaryKey
      const slugOptions = definition.slug
      if (slugOptions !== undefined && (!state.exists || slugOptions.onUpdate)) {
        // A scope attribute left unset is written as its column default, so the check must compare against that value.
        const scopeValues = Object.fromEntries(slugOptions.scope.map((attribute) => [attribute, self[attribute] ?? definition.columns[attribute]?.default]))
        self[slugOptions.column] = await uniqueSlug(slugOptions, attributesOf(definition, self), async (candidate) => {
          let query = db.from(definition.table).where(columnName(definition, slugOptions.column), candidate)
          for (const [attribute, value] of Object.entries(scopeValues)) query = query.where(columnName(definition, attribute), value as DbValue)
          if (state.exists) query = query.where(columnName(definition, pk), '!=', self[pk] as DbValue)
          return (await query.first()) !== undefined
        })
      }
      const before = state.exists ? { ...state.original } : {}
      const event: HistoryEvent = pendingEvent.get(this) ?? (state.exists ? 'update' : 'create')
      pendingEvent.delete(this)
      if (state.exists) {
        const changed: Record<string, unknown> = {}
        for (const [attribute, value] of Object.entries(attributesOf(definition, self))) if (!Object.is(value, state.original[attribute]) && attribute !== pk) changed[attribute] = value
        if (Object.keys(changed).length > 0) {
          // Optimistic locking: the UPDATE applies only while the row still holds the version that was read.
          const lock = definition.version
          const expected = lock === undefined ? undefined : state.original[lock]
          if (lock !== undefined) changed[lock] = Number(expected ?? 0) + 1
          try {
            let query = db.from(definition.table).where(columnName(definition, pk), self[pk] as DbValue)
            if (lock !== undefined) query = query.where(columnName(definition, lock), expected as DbValue)
            const affected = await query.update(toRow(definition, changed))
            if (lock !== undefined && affected === 0) {
              throw new FactoriaError('FCT_E149', `${table}: the row changed since it was read (version ${String(expected)}), so the update was refused.`, { meta: { model: table, id: self[pk] } })
            }
          } catch (error) {
            throw mapConstraintError(definition, error, changed)
          }
          if (lock !== undefined) self[lock] = changed[lock]
        }
      } else {
        const values = attributesOf(definition, self)
        let result
        try {
          result = await db.from(definition.table).insert(toRow(definition, values))
        } catch (error) {
          throw mapConstraintError(definition, error, values)
        }
        const returned = result.rows[0]
        if (returned !== undefined) {
          for (const [attribute, meta] of Object.entries(definition.columns)) {
            const name = meta.column ?? snakeCase(attribute)
            if (Object.hasOwn(returned, name)) self[attribute] = readColumn(definition, attribute, returned[name])
          }
        } else {
          if (self[pk] === undefined && result.insertId !== undefined) self[pk] = result.insertId
          // Without RETURNING (MySQL), database defaults only reach the instance by reading the row back.
          if (self[pk] !== undefined) {
            const row = await db.from(definition.table).where(columnName(definition, pk), self[pk] as DbValue).first()
            if (row !== undefined) {
              for (const [attribute, meta] of Object.entries(definition.columns)) {
                const name = meta.column ?? snakeCase(attribute)
                if (Object.hasOwn(row, name)) self[attribute] = readColumn(definition, attribute, row[name])
              }
            }
          }
        }
        state.exists = true
      }
      state.original = { ...attributesOf(definition, self) }
      if (historyOf(definition) !== undefined) await recordChanges(db, definition, event, [changeEntry(definition, self[pk], before, state.original)], activeRuntime().logger)
      return this
    }

    get $trashed(): boolean {
      const self = this as unknown as Record<string, unknown>
      return definition.softDeletes !== undefined && self[definition.softDeletes] !== null && self[definition.softDeletes] !== undefined
    }

    async restore(client?: QueryClient): Promise<this> {
      if (definition.softDeletes === undefined) throw new FactoriaError('FCT_E082', `Model "${table}" does not soft-delete.`)
      const self = this as unknown as Record<string, unknown>
      self[definition.softDeletes] = null
      pendingEvent.set(this, 'restore')
      return this.save(client)
    }

    async forceDelete(client?: QueryClient): Promise<void> {
      await deleteRow(this as unknown as ModelInstance, client)
    }

    async delete(client?: QueryClient): Promise<void> {
      if (definition.softDeletes !== undefined) {
        const self = this as unknown as Record<string, unknown>
        self[definition.softDeletes] = Temporal.Now.instant()
        pendingEvent.set(this, 'delete')
        await this.save(client)
        return
      }
      await deleteRow(this as unknown as ModelInstance, client)
    }

    async refresh(client?: QueryClient): Promise<this> {
      const self = this as unknown as Record<string, unknown>
      const pk = definition.primaryKey
      const row = await clientFor(definition, client).from(definition.table).where(columnName(definition, pk), self[pk] as DbValue).firstOrFail()
      const fresh = hydrate(this.constructor as unknown as ModelClass, row)
      for (const attribute of Object.keys(definition.columns)) self[attribute] = fresh[attribute]
      stateOf(this).original = { ...attributesOf(definition, self) }
      return this
    }

    async load(...relations: readonly string[]): Promise<this> {
      await eagerLoad(this.constructor as unknown as ModelClass, [this as unknown as ModelInstance & Record<string, unknown>], relations, undefined)
      return this
    }

    merge(input: Readonly<Record<string, unknown>>): this {
      assertPlainObject(input, 'merge()')
      assign(definition, this as unknown as Record<string, unknown>, input)
      return this
    }

    related(name: string): RelatedHandle<unknown> {
      const owner = this.constructor as unknown as ModelClass
      const relation = resolveRelation(owner, name)
      const self = this as unknown as Record<string, unknown>
      const key = self[relation.localKey] as DbValue
      return {
        query: () => {
          if (relation.kind === 'belongsToMany') return new Query(relation.target, undefined).whereInPivot(relation.foreignKey, relation.pivot!, key) as never
          return new Query(relation.target, undefined).where(relation.foreignKey, key) as never
        },
        create: async (input) => {
          if (relation.kind !== 'hasMany' && relation.kind !== 'hasOne') throw new FactoriaError('FCT_E082', `related('${name}').create() needs a hasMany or hasOne relation.`)
          const instance = new relation.target() as ModelInstance & Record<string, unknown>
          assign(relation.target.definition, instance, { ...input, [relation.foreignKey]: key })
          return instance.save()
        },
        attach: async (ids) => {
          const pivot = relation.pivot
          if (pivot === undefined) throw new FactoriaError('FCT_E082', `related('${name}').attach() needs a belongsToMany relation.`)
          const existing = new Set((await clientFor(definition, undefined).from(pivot.table).where(pivot.foreignPivotKey, key).get()).map((row) => String(row[pivot.relatedPivotKey])))
          // Skip pairs already in the pivot and repeats within `ids` itself.
          const rows = ids
            .filter((id) => {
              const seen = existing.has(String(id))
              existing.add(String(id))
              return !seen
            })
            .map((id) => ({ [pivot.foreignPivotKey]: key, [pivot.relatedPivotKey]: id }))
          if (rows.length > 0) await clientFor(definition, undefined).from(pivot.table).insert(rows)
        },
        detach: async (ids) => {
          const pivot = relation.pivot
          if (pivot === undefined) throw new FactoriaError('FCT_E082', `related('${name}').detach() needs a belongsToMany relation.`)
          let query = clientFor(definition, undefined).from(pivot.table).where(pivot.foreignPivotKey, key)
          if (ids !== undefined) query = query.whereIn(pivot.relatedPivotKey, [...ids])
          return query.delete()
        },
      }
    }

    toJSON(): Record<string, unknown> {
      const self = this as unknown as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const attribute of Object.keys(definition.columns)) out[attribute] = serialize(self[attribute])
      for (const [name, value] of stateOf(this).relations) out[name] = Array.isArray(value) ? value.map((item: ModelInstance) => item.toJSON()) : value === null ? null : (value as ModelInstance).toJSON()
      return out
    }

    static query(this: ModelClass, client?: QueryClient): Query {
      return new Query(this, client)
    }

    static all(this: ModelClass, client?: QueryClient): Promise<unknown[]> {
      return new Query(this, client).get()
    }

    static find(this: ModelClass, id: string | number | bigint, client?: QueryClient): Promise<unknown> {
      return new Query(this, client).where(this.definition.primaryKey, id).first()
    }

    static findOrFail(this: ModelClass, id: string | number | bigint, client?: QueryClient): Promise<unknown> {
      return new Query(this, client).where(this.definition.primaryKey, id).firstOrFail()
    }

    static create(this: ModelClass, input: unknown, client?: QueryClient): Promise<unknown> {
      assertPlainObject(input, `${this.name}.create()`)
      const instance = new this() as ModelInstance & Record<string, unknown>
      assign(this.definition, instance, input)
      return instance.save(client)
    }

    static fill(input: unknown, allowList: readonly string[]): Record<string, unknown> {
      const out: Record<string, unknown> = {}
      if (typeof input !== 'object' || input === null) return out
      for (const key of allowList) {
        if (!Object.hasOwn(definition.columns, key)) throw new FactoriaError('FCT_E082', `${definition.table} has no attribute "${key}" to fill.`)
        if (Object.hasOwn(input, key)) out[key] = (input as Record<string, unknown>)[key]
      }
      return out
    }

    static make(this: ModelClass, input: unknown = {}): unknown {
      assertPlainObject(input, `${this.name}.make()`)
      const instance = new this() as ModelInstance & Record<string, unknown>
      assign(this.definition, instance, input)
      return instance
    }

    static scope(build: (query: ScopeQuery<unknown>) => ScopeQuery<unknown>): Scope<unknown> {
      return { '~scope': build }
    }

    static upsert(this: ModelClass, rows: readonly unknown[], upsertOptions: UpsertOptions, client?: QueryClient): Promise<number> {
      return upsertRows(this, rows, upsertOptions, client)
    }

    static async firstOrCreate(this: ModelClass, lookup: unknown, values?: unknown, client?: QueryClient): Promise<unknown> {
      return (await findOrInsert(this, lookup, values, client)).instance
    }

    static async updateOrCreate(this: ModelClass, lookup: unknown, values: unknown, client?: QueryClient): Promise<unknown> {
      const { instance, created } = await findOrInsert(this, lookup, values, client)
      if (created) return instance
      assign(definition, instance, values as Record<string, unknown>)
      return instance.save(client)
    }

    static dedupe(this: ModelClass, dedupeOptions: DedupeOptions, client?: QueryClient): Promise<DedupeResult> {
      return dedupeRows(this.name, definition, clientFor(definition, client), dedupeOptions)
    }

    static restoreDeduped(this: ModelClass, tag: string, client?: QueryClient): Promise<number> {
      return restoreDedupedRows(this.name, definition, clientFor(definition, client), tag)
    }

    static reencrypt(this: ModelClass, reencryptOptions: ReencryptOptions = {}, client?: QueryClient): Promise<number> {
      return reencryptRows(this, reencryptOptions, client)
    }
  }
  registerEncrypted(definition)
  registerHistory(definition, options.history)
  return Base as unknown as ModelBase<C>
}

function serialize(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Temporal.Instant || value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime) return value.toString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  return value
}

/** Schema-first models: `class User extends Model.define('users', { … }) {}`. */
export const Model = {
  define: defineModel,
}

/** Every relation a model class declares, resolved (for schema diff and `fct model:show`). */
export function relationsOf(model: ModelCtor): readonly ResolvedRelation[] {
  const owner = model as unknown as ModelClass
  return [...discoverRelations(owner).keys()].map((name) => resolveRelation(owner, name))
}

export type { ResolvedRelation }
