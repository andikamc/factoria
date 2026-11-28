import { FactoriaError } from '@factoria-js/core'
import type { ColumnDefinition, ColumnType, DbValue, Dialect } from '../contracts.ts'

/** `[A-Za-z_][A-Za-z0-9_$]*`: a plain SQL name. Anything else is never a column or table (FCT_E075). */
function isName(part: string): boolean {
  if (part.length === 0 || part.length > 128) return false
  for (let index = 0; index < part.length; index++) {
    const code = part.charCodeAt(index)
    const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
    const digit = code >= 48 && code <= 57
    if (!(letter || (index > 0 && (digit || code === 36)))) return false
  }
  return true
}

export function invalidIdentifier(name: string): FactoriaError {
  return new FactoriaError('FCT_E075', `"${name.slice(0, 80)}" is not a valid identifier: use a table or column name ([A-Za-z_][A-Za-z0-9_$]*, optionally table.column), never SQL.`)
}

/**
 * Quotes `name`, `table.column`, `*` and `table.*` with `open`/`close` quote characters.
 * Every part must be a plain name, so quoting is a formality and never the injection boundary.
 */
export function quoteWith(name: string, quote: string): string {
  if (name === '*') return '*'
  const parts = name.split('.')
  if (parts.length > 2) throw invalidIdentifier(name)
  return parts
    .map((part, index) => {
      if (part === '*' && index === parts.length - 1 && parts.length === 2) return '*'
      if (!isName(part)) throw invalidIdentifier(name)
      return `${quote}${part}${quote}`
    })
    .join('.')
}

/** Converts an integer from a driver to `number` when it is safe, otherwise `bigint`. */
export function toInteger(value: string | number | bigint): number | bigint {
  if (typeof value === 'number') return value
  const big = typeof value === 'bigint' ? value : BigInt(value)
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big
}

/** True when a time text already carries `Z` or a `+hh`/`-hh` offset after the time part. */
function hasOffset(text: string): boolean {
  if (text.endsWith('Z') || text.endsWith('z')) return true
  const time = text.slice(10)
  return time.includes('+') || time.lastIndexOf('-') > 0
}

/** An instant from text with an offset, or from zone-less text that is UTC (MySQL). */
export function instantFrom(text: string): Temporal.Instant {
  return hasOffset(text) ? Temporal.Instant.from(text) : Temporal.PlainDateTime.from(text).toZonedDateTime('UTC').toInstant()
}

/** Runs a Temporal conversion; only Temporal's RangeError (an invalid date such as 0000-00-00) keeps the input text. */
export function temporalOrText(value: string, convert: () => DbValue): DbValue {
  try {
    return convert()
  } catch (error) {
    if (error instanceof RangeError) return value
    throw error
  }
}

/** Shared value conversion; dialects override the engine-specific parts. */
export function fromDriverValue(value: unknown, type: ColumnType | undefined): DbValue {
  if (value === null || value === undefined) return null
  // MySQL zero/invalid dates are returned as their text, like mysql2 `dateStrings`, instead of failing the query.
  if (type === 'date' && typeof value === 'string') return temporalOrText(value, () => Temporal.PlainDate.from(value.slice(0, 10)))
  if (type === 'datetime' && typeof value === 'string') return temporalOrText(value, () => Temporal.PlainDateTime.from(value))
  if (type === 'timestamptz' && typeof value === 'string') return temporalOrText(value, () => instantFrom(value))
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value
    if (typeof value === 'number' || typeof value === 'bigint') return Number(value) !== 0
    if (typeof value === 'string') return value === '1' || value === 't' || value === 'true'
  }
  if (type === 'bigInteger' && (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint')) return toInteger(value)
  if (type === 'json' && typeof value !== 'string') return JSON.stringify(value)
  if (value instanceof Date) return Temporal.Instant.fromEpochMilliseconds(value.getTime())
  if (value instanceof Uint8Array) return Object.getPrototypeOf(value) === Uint8Array.prototype ? value : new Uint8Array(value)
  if (typeof value === 'bigint') return toInteger(value)
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime || value instanceof Temporal.Instant) return value
  // Arrays, ranges and other engine types come back as JSON text rather than an untyped object.
  return JSON.stringify(value)
}

/**
 * A JSON column's value for `json: 'object'`: text is parsed, and invalid text stays text so a query never fails on
 * stored data. A value the driver already parsed (an object, array, number or boolean) is returned unchanged.
 */
export function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value) as unknown
  } catch {
    return value
  }
}

/** A literal for DDL defaults, where engines do not accept bound parameters. Strings are quoted and escaped. */
export function literal(value: DbValue, booleanAsInteger: boolean): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return booleanAsInteger ? (value ? '1' : '0') : value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new FactoriaError('FCT_E075', `A column default must be a finite number, got ${value}.`)
    return String(value)
  }
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Uint8Array) throw new FactoriaError('FCT_E075', 'Binary column defaults are not supported; set the value in a seeder.')
  const text = typeof value === 'string' ? value : value.toString()
  if (text.includes('\0')) throw new FactoriaError('FCT_E075', 'A column default cannot contain NUL.')
  return `'${text.replaceAll("'", "''")}'`
}

export interface DialectSpec {
  readonly name: string
  readonly quote: string
  readonly placeholder: (index: number) => string
  readonly supportsReturning: boolean
  readonly transactionalDdl: boolean
  readonly columnType: (column: ColumnDefinition) => string
  readonly toDriver: (value: DbValue, type?: ColumnType) => unknown
  readonly fromDriver?: (value: unknown, type?: ColumnType) => DbValue
  readonly migrationPreamble?: () => string | undefined
}

/** Builds a frozen `Dialect` from the engine-specific parts. Dialects are pure: no I/O, no client library. */
export function createDialect(spec: DialectSpec): Dialect {
  return Object.freeze({
    name: spec.name,
    quoteIdentifier: (name: string) => quoteWith(name, spec.quote),
    placeholder: spec.placeholder,
    supportsReturning: spec.supportsReturning,
    transactionalDdl: spec.transactionalDdl,
    columnType: spec.columnType,
    toDriver: spec.toDriver,
    fromDriver: spec.fromDriver ?? fromDriverValue,
    migrationPreamble: spec.migrationPreamble ?? (() => undefined),
  })
}

/** `varchar(n)` length with a sane default. */
export function lengthOf(column: ColumnDefinition, fallback = 255): number {
  return column.length ?? fallback
}

/** `decimal(p, s)` with Laravel's defaults. */
export function precisionOf(column: ColumnDefinition): string {
  const [precision, scale] = column.precision ?? [8, 2]
  return `${precision}, ${scale}`
}
