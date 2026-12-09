import { FactoriaError } from '@factoria-js/core'

/** A decoded MaxMind DB map. It has no prototype, so a key such as `__proto__` is ordinary data. */
export interface MmdbRecord {
  readonly [key: string]: MmdbValue
}

/** A decoded MaxMind DB value. */
export type MmdbValue = string | number | bigint | boolean | Uint8Array | readonly MmdbValue[] | MmdbRecord

/** One decoded value and the offset of the byte after it. */
export interface Decoded {
  readonly value: MmdbValue
  readonly next: number
}

/** Nesting limit for maps, arrays and pointer chains; a loop of pointers stops here. */
const MAX_DEPTH = 512
/** Values one lookup may decode, pointer targets included, so shared pointers cannot amplify the work. */
const MAX_VALUES = 200_000

/** Strict UTF-8; `ignoreBOM` keeps a leading U+FEFF in the string, as the bytes hold it. */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Throws `FCT_E161`: the database file is malformed. */
export function invalid(reason: string): never {
  throw new FactoriaError('FCT_E161', `Invalid GeoIP database: ${reason}.`, { meta: { reason } })
}

/** True for a decoded map. */
export function isRecord(value: MmdbValue | undefined): value is MmdbRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array)
}

/** Integers beyond 2^53 stay `bigint`; smaller ones are plain numbers. */
function safeNumber(value: bigint): number | bigint {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value
}

/**
 * Decodes the MaxMind DB data section `[start, end)` of `buf`. Every read is bounds-checked against `end`, and
 * pointers are relative to `start`. Use one decoder per lookup: its budget counts the values of that lookup.
 */
export class Decoder {
  private readonly buf: Buffer
  private readonly start: number
  private readonly end: number
  private budget = MAX_VALUES

  constructor(buf: Buffer, start: number, end: number) {
    this.buf = buf
    this.start = start
    this.end = end
  }

  /** Decodes the value at absolute offset `at`. */
  decode(at: number, depth = 0): Decoded {
    if (depth > MAX_DEPTH) invalid('the data is nested too deeply or points in a loop')
    this.budget -= 1
    if (this.budget < 0) invalid('a record decodes to too much data')
    this.need(at, 1)
    const control = this.buf[at]!
    const type = control >> 5
    if (type === 1) return this.pointer(control, at + 1, depth)
    let offset = at + 1
    let wide = type
    if (type === 0) {
      this.need(offset, 1)
      wide = this.buf[offset]! + 7
      offset += 1
      if (wide < 8) invalid(`type ${wide} is not an extended type`)
    }
    let size = control & 0x1f
    if (size === 29) {
      this.need(offset, 1)
      size = 29 + this.buf[offset]!
      offset += 1
    } else if (size === 30) {
      this.need(offset, 2)
      size = 285 + this.buf.readUInt16BE(offset)
      offset += 2
    } else if (size === 31) {
      this.need(offset, 3)
      size = 65821 + this.unsigned(offset, 3)
      offset += 3
    }
    return this.value(wide, size, offset, depth)
  }

  private need(offset: number, count: number): void {
    if (offset < this.start || offset + count > this.end) invalid('a value runs past the end of the data section')
  }

  private unsigned(offset: number, size: number): number {
    let value = 0
    for (let i = 0; i < size; i++) value = value * 256 + this.buf[offset + i]!
    return value
  }

  private wide(offset: number, size: number, max: number): Decoded {
    if (size > max) invalid(`an integer of ${size} bytes is too large`)
    this.need(offset, size)
    let value = 0n
    for (let i = 0; i < size; i++) value = (value << 8n) | BigInt(this.buf[offset + i]!)
    return { value: safeNumber(value), next: offset + size }
  }

  private text(offset: number, size: number): string {
    this.need(offset, size)
    try {
      return strictUtf8.decode(this.buf.subarray(offset, offset + size))
    } catch {
      return invalid('a string is not valid UTF-8')
    }
  }

  private value(type: number, size: number, offset: number, depth: number): Decoded {
    switch (type) {
      case 2:
        return { value: this.text(offset, size), next: offset + size }
      case 3:
        if (size !== 8) invalid('a double is not 8 bytes long')
        this.need(offset, 8)
        return { value: this.buf.readDoubleBE(offset), next: offset + 8 }
      case 4:
        this.need(offset, size)
        return { value: new Uint8Array(this.buf.subarray(offset, offset + size)), next: offset + size }
      case 5:
      case 6: {
        const max = type === 5 ? 2 : 4
        if (size > max) invalid(`an integer of ${size} bytes is too large`)
        this.need(offset, size)
        return { value: this.unsigned(offset, size), next: offset + size }
      }
      case 7:
        return this.map(offset, size, depth)
      case 8: {
        if (size > 4) invalid('an int32 is longer than 4 bytes')
        this.need(offset, size)
        if (size === 0) return { value: 0, next: offset }
        const raw = this.unsigned(offset, size)
        return { value: size === 4 && raw >= 2 ** 31 ? raw - 2 ** 32 : raw, next: offset + size }
      }
      case 9:
        return this.wide(offset, size, 8)
      case 10:
        return this.wide(offset, size, 16)
      case 11:
        return this.array(offset, size, depth)
      case 14:
        if (size > 1) invalid('a boolean is not 0 or 1')
        return { value: size === 1, next: offset }
      case 15:
        if (size !== 4) invalid('a float is not 4 bytes long')
        this.need(offset, 4)
        return { value: this.buf.readFloatBE(offset), next: offset + 4 }
      default:
        return invalid(`type ${type} is not supported`)
    }
  }

  private map(offset: number, size: number, depth: number): Decoded {
    const record: Record<string, MmdbValue> = Object.create(null)
    let next = offset
    for (let i = 0; i < size; i++) {
      const key = this.decode(next, depth + 1)
      if (typeof key.value !== 'string') invalid('a map key is not a string')
      if (Object.hasOwn(record, key.value)) invalid('a map repeats a key')
      const item = this.decode(key.next, depth + 1)
      record[key.value] = item.value
      next = item.next
    }
    return { value: record, next }
  }

  private array(offset: number, size: number, depth: number): Decoded {
    const items: MmdbValue[] = []
    let next = offset
    for (let i = 0; i < size; i++) {
      const item = this.decode(next, depth + 1)
      items.push(item.value)
      next = item.next
    }
    return { value: items, next }
  }

  private pointer(control: number, offset: number, depth: number): Decoded {
    const form = (control >> 3) & 0x3
    const high = control & 0x7
    const count = form === 3 ? 4 : form + 1
    this.need(offset, count)
    const b = this.buf
    let target: number
    if (form === 0) target = (high << 8) | b[offset]!
    else if (form === 1) target = ((high << 16) | (b[offset]! << 8) | b[offset + 1]!) + 2048
    else if (form === 2) target = ((high << 24) | (b[offset]! << 16) | (b[offset + 1]! << 8) | b[offset + 2]!) + 526336
    else target = b.readUInt32BE(offset)
    const at = this.start + target
    if (at >= this.end) invalid('a pointer points past the end of the data section')
    if (this.buf[at]! >> 5 === 1) invalid('a pointer points to another pointer')
    return { value: this.decode(at, depth + 1).value, next: offset + count }
  }
}
