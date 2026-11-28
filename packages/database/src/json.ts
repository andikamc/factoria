/**
 * JSON-safe copies of query values. Engine values that JSON cannot carry (bigint, Temporal, bytes) become text;
 * the same rules as `serialize` in `@factoria-js/reports`, kept here so the database package needs no reports import.
 */

/** A value as JSON text or a plain JSON value: bigint and Temporal as text, bytes as base64, anything else unchanged. */
export function jsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Temporal.Instant || value instanceof Temporal.PlainDate || value instanceof Temporal.PlainDateTime) return value.toString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  return value
}

/** A row with every value passed through `jsonValue`; the keys stay as they are. */
export function jsonRow(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, jsonValue(value)]))
}
