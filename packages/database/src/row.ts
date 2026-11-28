import { FactoriaError } from '@factoria-js/core'
import type { DbValue, JsonValue, Row } from './contracts.ts'

/** Typed readers of one result row. Each reader takes a column name; an unexpected value throws `FCT_E075`. */
export interface RowReaders {
  /** A string; a finite number or a bigint is converted with `String`. */
  readonly string: (key: string) => string
  /** A finite number, a bigint within the safe integer range, or numeric text that is finite. */
  readonly number: (key: string) => number
  /** A boolean, `0` or `1` as number or bigint, or the text `'0'` or `'1'`. */
  readonly bool: (key: string) => boolean
  /** A `Temporal.Instant`, the type the drivers return for TIMESTAMP and timestamptz columns. */
  readonly instant: (key: string) => Temporal.Instant
  /**
   * A JSON column: the parsed value from `json: 'object'`, or the JSON text (parsed here) from the default `'text'`.
   * Text that is not valid JSON throws `FCT_E075`.
   */
  readonly json: (key: string) => JsonValue
  /** The same four readers, returning `null` when the value is `null`, `undefined` or the column is missing. */
  readonly optional: {
    readonly string: (key: string) => string | null
    readonly number: (key: string) => number | null
    readonly bool: (key: string) => boolean | null
    readonly instant: (key: string) => Temporal.Instant | null
    /** Like `json`, returning `null` when the value is `null`, `undefined` or the column is missing. */
    readonly json: (key: string) => JsonValue | null
  }
}

const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER)
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER)
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i

type Present = Exclude<DbValue, null>

/** How one reader converts a present value; `undefined` refuses it. */
interface Reading<T> {
  readonly expected: string
  readonly from: (value: Present) => T | undefined
}

const STRING: Reading<string> = {
  expected: 'a string, number or bigint',
  from(value) {
    if (typeof value === 'string') return value
    if (typeof value === 'bigint') return String(value)
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    return undefined
  },
}

const NUMBER: Reading<number> = {
  expected: 'a finite number, a safe integer or numeric text',
  from(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value === 'bigint') return value >= SAFE_MIN && value <= SAFE_MAX ? Number(value) : undefined
    if (typeof value === 'string' && DECIMAL.test(value.trim())) {
      const number = Number(value.trim())
      return Number.isFinite(number) ? number : undefined
    }
    return undefined
  },
}

const BOOL: Reading<boolean> = {
  expected: 'a boolean, 0 or 1, or the text 0 or 1',
  from(value) {
    if (typeof value === 'boolean') return value
    if (typeof value === 'number' && (value === 0 || value === 1)) return value === 1
    if (typeof value === 'bigint' && (value === 0n || value === 1n)) return value === 1n
    if (typeof value === 'string' && (value === '0' || value === '1')) return value === '1'
    return undefined
  },
}

const INSTANT: Reading<Temporal.Instant> = {
  expected: 'a Temporal.Instant',
  from: (value) => (value instanceof Temporal.Instant ? value : undefined),
}

/** Text that is not valid JSON is refused; a value the driver already parsed passes through. */
const JSON_VALUE: Reading<JsonValue> = {
  expected: 'a JSON value or JSON text',
  from(value) {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as JsonValue
      } catch {
        return undefined
      }
    }
    if (value instanceof Temporal.Instant || value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime || value instanceof Uint8Array) return undefined
    if (typeof value === 'bigint') return undefined
    return value as JsonValue
  },
}

/** The message names the column and the expected type, never the value. */
function readRequired<T>(row: Row, key: string, reading: Reading<T>): T {
  const value = row[key]
  const out = value === null || value === undefined ? undefined : reading.from(value)
  if (out === undefined) throw new FactoriaError('FCT_E075', `Column "${key}" must hold ${reading.expected}.`, { meta: { column: key } })
  return out
}

/**
 * Typed readers for one result row: `rowOf(row).number('total')`, `rowOf(row).optional.instant('shipped_at')`.
 * A value of another type throws `FCT_E075` with the column in `meta.column`, so a wrong column type fails at the
 * read instead of further on.
 */
export function rowOf(row: Row): RowReaders {
  const required = <T>(reading: Reading<T>) => (key: string): T => readRequired(row, key, reading)
  const optional = <T>(reading: Reading<T>) => (key: string): T | null => {
    const value = row[key]
    return value === null || value === undefined ? null : readRequired(row, key, reading)
  }
  return {
    string: required(STRING),
    number: required(NUMBER),
    bool: required(BOOL),
    instant: required(INSTANT),
    json: required(JSON_VALUE),
    optional: {
      string: optional(STRING),
      number: optional(NUMBER),
      bool: optional(BOOL),
      instant: optional(INSTANT),
      json: optional(JSON_VALUE),
    },
  }
}
