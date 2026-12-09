/**
 * A strict, bounded CBOR decoder (RFC 8949) for the subset WebAuthn needs: unsigned and negative integers, byte and
 * text strings, arrays, maps keyed by integer or text, and `false`, `true` and `null`. Floats, tags, indefinite
 * lengths, non-shortest integer forms, duplicate map keys and input over the limits are refused with a `CborError`.
 */

/** A map key: COSE and attestation maps use integers and text only. */
export type CborKey = number | string

/** A decoded CBOR value. */
export type CborValue = number | boolean | null | Uint8Array | string | readonly CborValue[] | ReadonlyMap<CborKey, CborValue>

/** Limits of every decode. */
export const CBOR_LIMITS = Object.freeze({
  /** Input size and string length, in bytes. */
  maxBytes: 64 * 1024,
  /** Nesting depth of arrays and maps. */
  maxDepth: 8,
  /** Data items in one decode, counting array elements and map entries. */
  maxItems: 256,
})

/** Malformed or out-of-bounds CBOR input. */
export class CborError extends Error {
  constructor(message: string) {
    super(`Malformed CBOR: ${message}.`)
    this.name = 'CborError'
  }
}

interface Cursor {
  readonly bytes: Uint8Array
  offset: number
  items: number
}

/** Byte length of the argument for each "additional information" value that carries one. */
const WIDTH: Readonly<Record<number, number>> = { 24: 1, 25: 2, 26: 4, 27: 8 }
/** Smallest argument that needs that width; smaller values must use a shorter form. */
const MINIMUM: Readonly<Record<number, number>> = { 24: 24, 25: 0x100, 26: 0x1_0000, 27: 0x1_0000_0000 }

function take(cursor: Cursor, length: number): Uint8Array {
  if (length > cursor.bytes.length - cursor.offset) throw new CborError('truncated input')
  const view = cursor.bytes.subarray(cursor.offset, cursor.offset + length)
  cursor.offset += length
  return view
}

function readArgument(cursor: Cursor, info: number): number {
  if (info < 24) return info
  const width = WIDTH[info]
  if (width === undefined) throw new CborError('indefinite or reserved length')
  let value = 0
  for (const byte of take(cursor, width)) value = value * 256 + byte
  if (value < MINIMUM[info]!) throw new CborError('integer not in shortest form')
  if (value > Number.MAX_SAFE_INTEGER) throw new CborError('integer out of range')
  return value
}

function checkedLength(length: number): number {
  if (length > CBOR_LIMITS.maxBytes) throw new CborError('string longer than the limit')
  return length
}

function decodeText(view: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(view)
  } catch {
    throw new CborError('text string is not valid UTF-8')
  }
}

function decodeItem(cursor: Cursor, depth: number): CborValue {
  if (depth > CBOR_LIMITS.maxDepth) throw new CborError('nesting deeper than the limit')
  cursor.items += 1
  if (cursor.items > CBOR_LIMITS.maxItems) throw new CborError('more items than the limit')
  const initial = take(cursor, 1)[0]!
  const major = initial >> 5
  const info = initial & 0x1f
  if (major === 7) {
    if (info === 20) return false
    if (info === 21) return true
    if (info === 22) return null
    throw new CborError('unsupported simple value or float')
  }
  const argument = readArgument(cursor, info)
  switch (major) {
    case 0:
      return argument
    case 1:
      return -1 - argument
    case 2:
      return new Uint8Array(take(cursor, checkedLength(argument)))
    case 3:
      return decodeText(take(cursor, checkedLength(argument)))
    case 4: {
      if (argument > CBOR_LIMITS.maxItems) throw new CborError('array longer than the limit')
      const items: CborValue[] = []
      for (let index = 0; index < argument; index++) items.push(decodeItem(cursor, depth + 1))
      return items
    }
    case 5: {
      if (argument > CBOR_LIMITS.maxItems) throw new CborError('map larger than the limit')
      const entries = new Map<CborKey, CborValue>()
      for (let index = 0; index < argument; index++) {
        const key = decodeItem(cursor, depth + 1)
        if (typeof key !== 'number' && typeof key !== 'string') throw new CborError('unsupported map key type')
        if (entries.has(key)) throw new CborError('duplicate map key')
        entries.set(key, decodeItem(cursor, depth + 1))
      }
      return entries
    }
    default:
      throw new CborError('tags are not supported')
  }
}

/**
 * Decodes one item starting at `offset` and reports where it ends. Trailing bytes are left alone, which is how
 * WebAuthn's authenticator data carries a COSE key followed by optional extensions.
 */
export function decodeCborAt(bytes: Uint8Array, offset = 0): { readonly value: CborValue; readonly end: number } {
  if (bytes.length > CBOR_LIMITS.maxBytes) throw new CborError('input longer than the limit')
  const cursor: Cursor = { bytes, offset, items: 0 }
  const value = decodeItem(cursor, 0)
  return { value, end: cursor.offset }
}

/** Decodes a whole input: exactly one item and no trailing bytes. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const { value, end } = decodeCborAt(bytes)
  if (end !== bytes.length) throw new CborError('trailing bytes after the item')
  return value
}
