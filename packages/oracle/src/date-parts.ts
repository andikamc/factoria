/**
 * node-oracledb thin mode decodes DATE/TIMESTAMP into a JavaScript `Date`, which keeps milliseconds only and,
 * for zone-less types, uses the process time zone (so a wall-clock time that does not exist locally shifts).
 * Its fetch-as-string path formats that `Date` client-side, so it cannot help either.
 *
 * This wraps the decoder once, additively: the `Date` it returns is unchanged, and it gains a non-enumerable
 * symbol property with the exact wire components (nanoseconds included). The driver builds Temporal values from
 * those. When the internal module is missing (another oracledb layout), nothing is patched and the driver falls
 * back to the `Date` (millisecond precision).
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export interface DateParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly nanosecond: number
}

export const DATE_PARTS: unique symbol = Symbol.for('factoria.oracle.dateParts')

const PATCHED = Symbol.for('factoria.oracle.dateParts.patched')

type Parse = (this: unknown, buf: Buffer, useLocalTime?: boolean, useDbTz?: boolean) => unknown

export function installDatePartsHook(): boolean {
  let proto: { parseOracleDate?: Parse; [PATCHED]?: true }
  try {
    const require = createRequire(import.meta.url)
    const root = dirname(require.resolve('oracledb/package.json'))
    const mod = require(join(root, 'lib', 'impl', 'datahandlers', 'buffer.js')) as { BaseBuffer?: { prototype: typeof proto } }
    if (mod.BaseBuffer === undefined) return false
    proto = mod.BaseBuffer.prototype
  } catch {
    return false
  }
  if (proto[PATCHED] === true) return true
  const original = proto.parseOracleDate
  if (typeof original !== 'function') return false
  proto.parseOracleDate = function parseOracleDate(this: unknown, buf: Buffer, useLocalTime?: boolean, useDbTz?: boolean): unknown {
    const value = original.call(this, buf, useLocalTime, useDbTz)
    // Wire layout: century+100, year+100, month, day, hour+1, minute+1, second+1, [fraction ns uint32 BE].
    // TIMESTAMP WITH TIME ZONE components are UTC. LOCAL TIME ZONE (useDbTz) is left to the Date.
    if (value instanceof Date && useDbTz !== true && buf.length >= 7) {
      const parts: DateParts = {
        year: (buf[0]! - 100) * 100 + buf[1]! - 100,
        month: buf[2]!,
        day: buf[3]!,
        hour: buf[4]! - 1,
        minute: buf[5]! - 1,
        second: buf[6]! - 1,
        nanosecond: buf.length >= 11 ? buf.readUInt32BE(7) : 0,
      }
      Object.defineProperty(value, DATE_PARTS, { value: parts, enumerable: false })
    }
    return value
  }
  proto[PATCHED] = true
  return true
}
