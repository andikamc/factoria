/** Shared helpers: identifiers from declarations only, value validation, model column mapping. */
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { StandardSchemaV1, ValidationIssue } from '@factoria-js/core'
import type { ColumnType, DbValue, Dialect, QueryBuilder, Row } from '@factoria-js/database'
import type { ModelCtor, ModelDefinition } from '@factoria-js/orm'

/** `createdAt` → `created_at` (the ORM's rule for attribute → column). */
export function snakeCase(name: string): string {
  let out = ''
  for (const char of name) {
    const lower = char.toLowerCase()
    out += char !== lower && out.length > 0 ? `_${lower}` : lower
  }
  return out
}

/** Column of a model attribute (an attribute the model does not define is FCT_E128). */
export function columnOf(definition: ModelDefinition, attribute: string): string {
  const meta = definition.columns[attribute]
  if (meta === undefined) throw unknownField(`${definition.table} has no attribute "${attribute}".`, attribute)
  return meta.column ?? snakeCase(attribute)
}

export function typeOfColumn(definition: ModelDefinition, column: string): ColumnType | undefined {
  for (const [attribute, meta] of Object.entries(definition.columns)) if ((meta.column ?? snakeCase(attribute)) === column) return meta.type
  return undefined
}

export function attributeOfColumn(definition: ModelDefinition, column: string): string | undefined {
  for (const [attribute, meta] of Object.entries(definition.columns)) if ((meta.column ?? snakeCase(attribute)) === column) return attribute
  return undefined
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A declared key used as an output column name: letters, digits and `_` only. */
export function assertKey(kind: string, key: string): void {
  if (!NAME.test(key)) throw new FactoriaError('FCT_E082', `${kind} "${key}" must be letters, digits and _ (it becomes a column alias).`)
}

/** FCT_E128 (400): the request named something the report does not declare. */
export function unknownField(message: string, field: string, allowed?: readonly string[]): FactoriaError {
  return new FactoriaError('FCT_E128', allowed === undefined ? message : `${message} Allowed: ${allowed.length === 0 ? '(none)' : allowed.join(', ')}.`, {
    expose: true,
    meta: { field, ...(allowed === undefined ? {} : { allowed: [...allowed] }) },
  })
}

/** Runs a Standard Schema; failures become FCT_E042 (422) with pointers under `pointer`. */
export async function parseWith<T>(schema: StandardSchemaV1<unknown, T>, value: unknown, pointer: string): Promise<T> {
  const result = await schema['~standard'].validate(value)
  if (result.issues === undefined) return result.value
  throw new FactoriaError('FCT_E042', 'Validation failed.', { expose: true, issues: toIssues(result.issues, pointer) })
}

export function toIssues(issues: readonly StandardSchemaV1.Issue[], pointer: string): ValidationIssue[] {
  return issues.map((issue) => ({ pointer: [pointer, ...(issue.path ?? []).map((part) => String(typeof part === 'object' && part !== null ? part.key : part))].join('/'), detail: issue.message }))
}

/** A JSON-safe copy of a value: bigint, Date, and Temporal as ISO text, non-finite numbers as null, bytes as base64. */
export function serialize(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (value instanceof Temporal.Instant || value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime || value instanceof Temporal.ZonedDateTime) {
    return value.toString()
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  return value
}

/** A row as JSON text (stable for comparison: same driver round trip → same text). */
export function rowJson(row: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, serialize(value ?? null)])))
}

/**
 * Two JSON texts with the same content. A `json` column may hand the text back reformatted (PostgreSQL `jsonb`
 * reorders keys and drops whitespace), so stored rows are compared by value, keys sorted, never as raw text.
 */
export function sameJson(a: string, b: string): boolean {
  if (a === b) return true
  return canonical(JSON.parse(a)) === canonical(JSON.parse(b))
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.keys(value).toSorted().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** A JSON value back to what a column of `type` takes. */
export function deserialize(type: ColumnType | undefined, value: unknown): DbValue {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return value as DbValue
  switch (type) {
    case 'timestamptz':
      return Temporal.Instant.from(value)
    case 'date':
      return Temporal.PlainDate.from(value)
    case 'datetime':
      return Temporal.PlainDateTime.from(value)
    case 'binary':
      return new Uint8Array(Buffer.from(value, 'base64'))
    case 'bigInteger':
    case 'bigIncrements':
      return /^-?\d+$/.test(value) ? (Number.isSafeInteger(Number(value)) ? Number(value) : BigInt(value)) : value
    case 'integer':
    case 'increments':
      return /^-?\d+$/.test(value) ? Number(value) : value
    default:
      return value
  }
}

/** True for an engine unique violation (SQLite, PostgreSQL, MySQL/MariaDB). */
export function isUniqueViolation(error: unknown): boolean {
  if (!isFactoriaError(error)) return false
  if (error.code === 'FCT_E083') return true
  if (error.code !== 'FCT_E071') return false
  const engineCode = String(error.meta.engineCode ?? '')
  const text = error.message.toLowerCase()
  return engineCode === '23505' || engineCode === 'ER_DUP_ENTRY' || engineCode === '2067' || engineCode === '1555' || text.includes('unique constraint') || text.includes('duplicate')
}

/** The model a declaration names, with its table, primary key column and soft-delete column. */
export interface BaseTable {
  readonly table: string
  readonly primaryKey: string
  readonly softDeletes: string | undefined
  readonly model: ModelCtor | undefined
}

export function baseOf(source: ModelCtor | { readonly table: string; readonly primaryKey?: string }): BaseTable {
  if ('definition' in source) {
    const definition = source.definition
    return {
      table: definition.table,
      primaryKey: columnOf(definition, definition.primaryKey),
      softDeletes: definition.softDeletes === undefined ? undefined : columnOf(definition, definition.softDeletes),
      model: source,
    }
  }
  return { table: source.table, primaryKey: source.primaryKey ?? 'id', softDeletes: undefined, model: undefined }
}

/**
 * Case-insensitive `like` that treats `%` and `_` in the value literally, the same on every engine:
 * PostgreSQL's LIKE is case-sensitive while SQLite's and MySQL's default collations are not, so both
 * sides are lowercased in SQL (`escape '!'` keeps the value's wildcards literal).
 */
export function likeCondition(dialect: Dialect, column: string): string {
  return `lower(${dialect.quoteIdentifier(column)}) like lower(?) escape '!'`
}

/**
 * The bound value for `likeCondition`: wraps `value` in `%…%` for a contains match and escapes `!`, `%` and `_`
 * with `!`, the escape character `likeCondition` declares, so they match literally.
 */
export function likeValue(value: string): string {
  return `%${value.replace(/[!%_]/g, (char) => `!${char}`)}%`
}

/**
 * True when `query` carries WHERE conditions. `whereGroup(() => query)` adds a group made of `query`'s own
 * conditions, which compiles to nothing when there are none: comparing the two compiled forms tells, using only
 * the builder's public API, whether anything was there.
 */
export function hasConditions(query: QueryBuilder): boolean {
  return query.whereGroup(() => query).toSQL().sql !== query.toSQL().sql
}

/**
 * The app's base query with its row rules applied as ONE parenthesised group, so conditions added after it
 * (soft deletes, filters, search) narrow every branch of an `orWhere` in the scope. A base query that already
 * has conditions is refused: they could not be grouped any more, and an ungrouped `or` there would let rows
 * escape every later condition.
 */
export function scoped(query: QueryBuilder, scope: ((query: QueryBuilder) => QueryBuilder) | undefined, where: string): QueryBuilder {
  if (hasConditions(query)) {
    throw new FactoriaError('FCT_E082', `${where}: the base query must not have where() conditions; pass them as \`scope\` so they are grouped as one unit (an orWhere() there would otherwise escape the filters).`)
  }
  return scope === undefined ? query : query.whereGroup((group) => scope(group))
}

/** Own-property lookup for maps of declared names: `__proto__`, `toString`, `constructor` are never found. */
export function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : undefined
}

/** Last segment of a qualified column (`users.id` → `id`): the key a driver puts in the row. */
export function rowKey(column: string): string {
  const dot = column.lastIndexOf('.')
  return dot === -1 ? column : column.slice(dot + 1)
}

export function scalar(value: unknown): value is string | number | boolean | bigint {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
}

export function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)
}

export type { Row }
