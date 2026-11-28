/**
 * Filter DSL. Only declared keys apply; values are bound, identifiers come from the declaration and are
 * quoted by the dialect, so request text never becomes SQL. Relation filters are `EXISTS (…)` subqueries:
 * they never join, so they never multiply rows and counts stay exact.
 */
import { FactoriaError } from '@factoria-js/core'
import type { StandardSchemaV1 } from '@factoria-js/core'
import type { DbValue, Dialect, QueryBuilder } from '@factoria-js/database'
import type { ModelCtor } from '@factoria-js/orm'
import { relationsOf } from '@factoria-js/orm'
import type { ApplyFiltersOptions, FilterOperator, FilterSet, FilterSpec } from './contracts.ts'
import { baseOf, columnOf, isEmpty, likeCondition, likeValue, parseWith, scalar, scoped, unknownField } from './util.ts'

const OPERATORS: ReadonlySet<FilterOperator> = new Set(['eq', 'in', 'like', 'gte', 'lte', 'between', 'null'])

/** One hop of a relation path: from the current table to the related one. */
interface Hop {
  readonly table: string
  /** Column on the related table … */
  readonly relatedColumn: string
  /** … equal to this column on the table before it. */
  readonly parentColumn: string
  /** belongsToMany: the pivot between them. */
  readonly pivot?: { readonly table: string; readonly parentKey: string; readonly relatedKey: string }
  readonly softDeletes: string | undefined
}

interface CompiledFilter {
  readonly key: string
  readonly schema: StandardSchemaV1 | undefined
  readonly build: (query: QueryBuilder, value: unknown, dialect: Dialect) => QueryBuilder
}

interface FilterSetInternal extends FilterSet {
  readonly compiled: ReadonlyMap<string, CompiledFilter>
}

const internals = new WeakMap<FilterSet, FilterSetInternal>()

function hopsFor(model: ModelCtor, path: string): Hop[] {
  const hops: Hop[] = []
  let owner = model
  for (const name of path.split('.')) {
    const relation = relationsOf(owner).find((candidate) => candidate.name === name)
    if (relation === undefined) throw new FactoriaError('FCT_E082', `${owner.definition.table} has no relation "${name}" (filter relation "${path}").`)
    const target = relation.target as unknown as ModelCtor
    const targetDefinition = target.definition
    const ownerDefinition = owner.definition
    const softDeletes = targetDefinition.softDeletes === undefined ? undefined : columnOf(targetDefinition, targetDefinition.softDeletes)
    if (relation.kind === 'belongsToMany') {
      const pivot = relation.pivot!
      hops.push({
        table: targetDefinition.table,
        relatedColumn: columnOf(targetDefinition, relation.foreignKey),
        parentColumn: columnOf(ownerDefinition, relation.localKey),
        pivot: { table: pivot.table, parentKey: pivot.foreignPivotKey, relatedKey: pivot.relatedPivotKey },
        softDeletes,
      })
    } else if (relation.kind === 'belongsTo') {
      // localKey is on the owner (the foreign key), foreignKey on the target (its key).
      hops.push({ table: targetDefinition.table, relatedColumn: columnOf(targetDefinition, relation.foreignKey), parentColumn: columnOf(ownerDefinition, relation.localKey), softDeletes })
    } else {
      hops.push({ table: targetDefinition.table, relatedColumn: columnOf(targetDefinition, relation.foreignKey), parentColumn: columnOf(ownerDefinition, relation.localKey), softDeletes })
    }
    owner = target
  }
  return hops
}

/** `column <op> ?` as SQL text with `?` placeholders and the bound values. */
function condition(dialect: Dialect, column: string, op: FilterOperator, value: unknown): { readonly sql: string; readonly bindings: DbValue[] } {
  const q = dialect.quoteIdentifier(column)
  switch (op) {
    case 'eq':
      return { sql: `${q} = ?`, bindings: [value as DbValue] }
    case 'gte':
      return { sql: `${q} >= ?`, bindings: [value as DbValue] }
    case 'lte':
      return { sql: `${q} <= ?`, bindings: [value as DbValue] }
    case 'like':
      return { sql: likeCondition(dialect, column), bindings: [likeValue(String(value))] }
    case 'in': {
      const values = value as readonly DbValue[]
      return { sql: `${q} in (${values.map(() => '?').join(', ')})`, bindings: [...values] }
    }
    case 'between': {
      const [low, high] = value as readonly [DbValue, DbValue]
      return { sql: `${q} between ? and ?`, bindings: [low, high] }
    }
    case 'null':
      return { sql: value === true ? `${q} is null` : `${q} is not null`, bindings: [] }
  }
}

/** Shape check for the operator, after the schema ran. */
function checkValue(key: string, op: FilterOperator, value: unknown): unknown {
  const bad = (expected: string): FactoriaError =>
    new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: `#/filters/${key}`, detail: `expected ${expected}` }] })
  switch (op) {
    case 'in': {
      // A single scalar is the one-item list: `in` then builds the same SQL as `[value]`.
      const list = scalar(value) ? [value] : value
      if (!Array.isArray(list) || list.length === 0 || !list.every(scalar)) throw bad('a non-empty list of values')
      if (list.length > 1000) throw bad('at most 1000 values')
      return list
    }
    case 'between':
      if (!Array.isArray(value) || value.length !== 2 || !value.every((item) => scalar(item) || item instanceof Temporal.Instant || item instanceof Temporal.PlainDate || item instanceof Temporal.PlainDateTime)) throw bad('[from, to]')
      return value
    case 'null':
      if (value === true || value === 'true' || value === '1' || value === 1) return true
      if (value === false || value === 'false' || value === '0' || value === 0) return false
      throw bad('true or false')
    case 'like':
      if (typeof value !== 'string') throw bad('text')
      return value
    default:
      if (!(scalar(value) || value instanceof Temporal.Instant || value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime)) throw bad('a single value')
      return value
  }
}

function compile(base: ReturnType<typeof baseOf>, key: string, spec: FilterSpec): CompiledFilter {
  if (typeof spec === 'string') spec = { column: spec }
  const schema = spec.schema
  if ('apply' in spec) {
    const apply = spec.apply
    return { key, schema, build: (query, value) => apply(query, value) }
  }
  const op = spec.op ?? 'eq'
  if (!OPERATORS.has(op)) throw new FactoriaError('FCT_E082', `Filter "${key}": unknown operator "${String(op)}".`)
  if ('relation' in spec) {
    if (base.model === undefined) throw new FactoriaError('FCT_E082', `Filter "${key}": relation filters need a model.`)
    const hops = hopsFor(base.model, spec.relation)
    const target = relationTarget(base.model, spec.relation).definition
    const column = target.columns[spec.column] === undefined ? spec.column : columnOf(target, spec.column)
    // Validates the identifier once, at definition time.
    columnIdentifierCheck(column)
    return {
      key,
      schema,
      build: (query, value, dialect) => {
        const checked = checkValue(key, op, value)
        const compiled = existsSql(dialect, base.table, hops, (alias) => condition(dialect, `${alias}.${column}`, op, checked))
        return query.whereRaw(compiled.sql, compiled.bindings)
      },
    }
  }
  const column = base.model === undefined || base.model.definition.columns[spec.column] === undefined ? spec.column : columnOf(base.model.definition, spec.column)
  columnIdentifierCheck(column)
  return {
    key,
    schema,
    build: (query, value, dialect) => {
      const compiled = condition(dialect, `${base.table}.${column}`, op, checkValue(key, op, value))
      return query.whereRaw(compiled.sql, compiled.bindings)
    },
  }
}

function relationTarget(model: ModelCtor, path: string): ModelCtor {
  let owner = model
  for (const name of path.split('.')) owner = relationsOf(owner).find((candidate) => candidate.name === name)!.target as unknown as ModelCtor
  return owner
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/

function columnIdentifierCheck(column: string): true {
  if (!IDENTIFIER.test(column)) throw new FactoriaError('FCT_E082', `"${column}" is not a column name.`)
  return true
}

/**
 * `exists (select 1 from t1 [join pivot] where t1.k = parent.k and exists (… and <inner>))`, nested per hop.
 * Tables in a chain are aliased r0, r1, … so a relation back to the same table stays unambiguous.
 */
function existsSql(dialect: Dialect, baseTable: string, hops: readonly Hop[], innerOnLast: (alias: string) => { readonly sql: string; readonly bindings: DbValue[] }): { readonly sql: string; readonly bindings: DbValue[] } {
  const q = (name: string): string => dialect.quoteIdentifier(name)
  let bindings: DbValue[] = []
  const build = (index: number, parent: string): string => {
    const hop = hops[index]!
    const alias = `r${index}`
    const isLast = index === hops.length - 1
    const parts: string[] = []
    let from = `${q(hop.table)} ${q(alias)}`
    if (hop.pivot !== undefined) {
      const pivotAlias = `p${index}`
      from += ` inner join ${q(hop.pivot.table)} ${q(pivotAlias)} on ${q(`${pivotAlias}.${hop.pivot.relatedKey}`)} = ${q(`${alias}.${hop.relatedColumn}`)}`
      parts.push(`${q(`${pivotAlias}.${hop.pivot.parentKey}`)} = ${q(`${parent}.${hop.parentColumn}`)}`)
    } else {
      parts.push(`${q(`${alias}.${hop.relatedColumn}`)} = ${q(`${parent}.${hop.parentColumn}`)}`)
    }
    if (hop.softDeletes !== undefined) parts.push(`${q(`${alias}.${hop.softDeletes}`)} is null`)
    if (isLast) {
      const inner = innerOnLast(alias)
      parts.push(inner.sql)
      bindings = inner.bindings
    } else parts.push(build(index + 1, alias))
    return `exists (select 1 from ${from} where ${parts.join(' and ')})`
  }
  const sql = build(0, baseTable)
  return { sql, bindings }
}

/**
 * Declares the filters of a model (or a plain table): each key maps to a column, a relation column, or a
 * function. Every key may carry a Standard Schema that validates (and may coerce) its value.
 */
export function defineFilters(source: ModelCtor | { readonly table: string; readonly primaryKey?: string }, specs: Readonly<Record<string, FilterSpec>>): FilterSet {
  const base = baseOf(source)
  const compiled = new Map<string, CompiledFilter>()
  for (const [key, spec] of Object.entries(specs)) compiled.set(key, compile(base, key, spec))
  const set: FilterSetInternal = Object.freeze({ kind: 'filters' as const, table: base.table, primaryKey: base.primaryKey, keys: Object.freeze([...compiled.keys()]), compiled })
  const exposed: FilterSet = Object.freeze({ kind: 'filters' as const, table: set.table, primaryKey: set.primaryKey, keys: set.keys })
  internals.set(exposed, set)
  return exposed
}

function internalOf(filters: FilterSet): FilterSetInternal {
  const set = internals.get(filters)
  if (set === undefined) throw new FactoriaError('FCT_E082', 'Not a filter set: create it with defineFilters().')
  return set
}

/**
 * The validated, declared entries of `input` (undeclared keys refused or dropped, empty values skipped),
 * ready to apply. Async because schemas may be async.
 */
export async function parseFilters(filters: FilterSet, input: Readonly<Record<string, unknown>> | undefined, options: ApplyFiltersOptions = {}): Promise<readonly (readonly [string, unknown])[]> {
  const set = internalOf(filters)
  if (input === undefined || input === null) return []
  if (typeof input !== 'object' || Array.isArray(input)) throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: [{ pointer: '#/filters', detail: 'expected an object' }] })
  const out: (readonly [string, unknown])[] = []
  for (const [key, raw] of Object.entries(input)) {
    const filter = set.compiled.get(key)
    if (filter === undefined) {
      if (options.unknown === 'ignore') continue
      throw unknownField(`Unknown filter "${key}".`, key, set.keys)
    }
    if (isEmpty(raw)) continue
    const value = filter.schema === undefined ? raw : await parseWith(filter.schema, raw, `#/filters/${key}`)
    if (isEmpty(value)) continue
    out.push([key, value])
  }
  return out
}

/** Applies parsed entries to a builder (synchronous; used by datatable and widgets). */
export function applyParsed(filters: FilterSet, query: QueryBuilder, entries: readonly (readonly [string, unknown])[], dialect: Dialect): QueryBuilder {
  const set = internalOf(filters)
  return entries.reduce((current, [key, value]) => set.compiled.get(key)!.build(current, value, dialect), query)
}

/**
 * Applies the declared filters named in `input` to `query` (a database query builder on the filters' table).
 * Unknown keys throw FCT_E128 unless `{ unknown: 'ignore' }`; empty values (`''`, `null`, `[]`) are skipped.
 *
 * Row rules go in `scope`, never as where() on `query`: the scope is applied as ONE group and the filters are
 * ANDed outside it, so `owner_id = me OR shared` is narrowed on both branches. A `query` that already has
 * conditions is refused (FCT_E082), because an orWhere() there could not be grouped any more.
 */
export async function applyFilters(query: QueryBuilder, filters: FilterSet, input: Readonly<Record<string, unknown>> | undefined, options: ApplyFiltersOptions & { readonly dialect: Dialect; readonly scope?: (query: QueryBuilder) => QueryBuilder }): Promise<QueryBuilder> {
  const parsed = await parseFilters(filters, input, options)
  return applyParsed(filters, scoped(query, options.scope, 'applyFilters query'), parsed, options.dialect)
}
