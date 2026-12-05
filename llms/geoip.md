# @factoria-js/geoip

- **Version**: `1.1.0`
- **Directory**: `packages/geoip`
- **Description**: Factoria GeoIP: reads MaxMind DB (.mmdb) files in pure TypeScript and looks up country and city by IP

## README

# @factoria-js/geoip

Reads MaxMind DB (`.mmdb`) files in pure TypeScript and looks up the country and city of an IP address. Format 2.0,
no native add-on.

```ts
import { readGeoIp } from '@factoria-js/geoip'

const bytes = new Uint8Array([0xab, 0xcd, 0xef, 0x4d])
const fails = () => readGeoIp(bytes)
void fails
```

`openGeoIp(path)` reads the file for you. The reader exposes `metadata`, `lookup(ip)`, `country(ip, { locale })` and
`city(ip, { locale })`. A name missing in a locale is `undefined`, an IPv4 address is found through the IPv4-mapped
subtree of an IPv6 database, and an IPv6 address in an IPv4 database is never found.

`geoIp(reader, { locale, trustForwardedFor })` is route middleware that puts the city on `ctx.state.geo`.

A malformed file throws `FCT_E148`: every read is bounds-checked, a pointer to a pointer is refused and a pointer
chain stops after 16 hops, so a corrupted or hostile database fails the lookup instead of crashing the process.

Databases are not downloaded or updated here; use MaxMind's own tool with an account ID and licence key kept in the
environment.

## Public entry point

`packages/geoip/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/geoip`: a pure-TypeScript reader for the MaxMind DB (`.mmdb`) format 2.0
 * (https://maxmind.github.io/MaxMind-DB/) with country and city lookups and route middleware.
 *
 * There is no native add-on and no third-party runtime dependency: the search tree and the data section are
 * decoded from the file's bytes directly. Every offset, length and pointer is bounds-checked against the
 * buffer before it is read, a pointer that lands on another pointer is refused, and a malformed file throws
 * {@link FactoriaError} `FCT_E148` instead of reading out of bounds.
 */
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Middleware } from '@factoria-js/http'

/** What the database says about itself, read from the metadata section at the end of the file. */
export interface GeoIpMetadata {
  /** The record layout name the database carries, e.g. `GeoIP2-City`. */
  readonly databaseType: string
  /** The address family the search tree addresses: 4 or 6. */
  readonly ipVersion: 4 | 6
  /** Number of nodes in the binary search tree. */
  readonly nodeCount: number
  /** Bits per record in a search tree node. Each node holds two records of this size. */
  readonly recordSize: 24 | 28 | 32
  /** Build time of the database, as a Unix epoch in seconds. */
  readonly buildEpoch: number
  /** The locale codes the records may be localized to. */
  readonly languages: readonly string[]
  /** A description per language code. */
  readonly description: Readonly<Record<string, string>>
}

/** A country or subdivision, as a code and a localized name. */
export interface GeoPlace {
  /** ISO 3166 code: two letters for a country, up to three alphanumerics for a subdivision. */
  readonly isoCode: string
  /** The name in the requested locale, or `undefined` when the record has no name in that locale. */
  readonly name: string | undefined
}

/** The city information of a record; a field the database does not carry is `undefined`. */
export interface GeoCity {
  /** The city name in the requested locale, or `undefined` when the record has no city name in that locale. */
  readonly name: string | undefined
  /** The postal code. Its format is the country's; GeoIP databases carry it for some countries only. */
  readonly postalCode: string | undefined
  /** The IANA time zone identifier, e.g. `Australia/Sydney`. */
  readonly timeZone: string | undefined
  /** Latitude in decimal degrees, north positive. */
  readonly latitude: number | undefined
  /** Longitude in decimal degrees, east positive. */
  readonly longitude: number | undefined
  /** The country, or `undefined` when the record has no country. */
  readonly country: GeoPlace | undefined
  /** The subdivisions from the largest to the smallest (state, county, …); empty when there are none. */
  readonly subdivisions: readonly GeoPlace[]
}

/** A raw decoded record: the map the data section stores for a network, with its keys as written. */
export interface MmdbRecord {
  readonly [key: string]: unknown
}

/** Options of {@link GeoIpReader.country} and {@link GeoIpReader.city}. */
export interface GeoLookupOptions {
  /** Locale to pick a name in, e.g. `en` or `ja`. Default `en`. */
  readonly locale?: string
}

/** A database opened by {@link readGeoIp} or {@link openGeoIp}. */
export interface GeoIpReader {
  /** What the database says about itself. */
  readonly metadata: GeoIpMetadata
  /**
   * The raw record for `ip`, or `undefined` when the database has no data for it — including when `ip` is not
   * an IP address, or is an IPv6 address and the database holds IPv4 data only. A corrupt record throws `FCT_E148`.
   */
  lookup(ip: string): MmdbRecord | undefined
  /** The country of `ip`, or `undefined` when the database has no data for it or no country in that data. */
  country(ip: string, options?: GeoLookupOptions): GeoPlace | undefined
  /** The city of `ip`, or `undefined` when the database has no data for it. */
  city(ip: string, options?: GeoLookupOptions): GeoCity | undefined
}

/** The marker that begins the metadata section: `\xab\xcd\xefMaxMind.com`. */
const METADATA_MARKER = Uint8Array.of(0xab, 0xcd, 0xef, 0x4d, 0x61, 0x78, 0x4d, 0x69, 0x6e, 0x64, 0x2e, 0x63, 0x6f, 0x6d)

/** The spec caps the metadata section, marker included, at 128 KiB. */
const MAX_METADATA_BYTES = 128 * 1024

/** How far a pointer may nest through containers, so a crafted structure cannot expand without bound. */
const MAX_POINTER_HOPS = 16

/** The 16-byte separator between the search tree and the data section. */
const DATA_SECTION_SEPARATOR = 16

const TWO_POW_24 = 2 ** 24
const TWO_POW_32 = 2 ** 32

const UTF8 = new TextDecoder('utf-8', { fatal: true })

// ─────────────────────────────────────────────────────────────────────────────
// Errors and bounds checks
// ─────────────────────────────────────────────────────────────────────────────

/** The single failure mode of this package: a file that is not a well-formed database. */
function corrupt(detail: string): FactoriaError {
  return new FactoriaError('FCT_E148', `The MaxMind DB file is malformed: ${detail}`)
}

/** True when `[offset, offset + length)` lies inside `bytes`. */
function fits(bytes: Uint8Array, offset: number, length: number): boolean {
  return Number.isSafeInteger(offset) && offset >= 0 && length >= 0 && offset <= bytes.length - length
}

/** A positioned decoder over one section: the whole file for data, the metadata slice for its own map. */
interface Decoder {
  readonly bytes: Uint8Array
  /** Offset the section's pointer values count from: the data section start, or the metadata start. */
  readonly base: number
  /** Offset just past the section; nothing at or beyond it is read. */
  readonly end: number
  /** Refuse a map that repeats a key. The spec requires unique keys in the metadata only. */
  readonly uniqueKeys?: boolean
}

/** Refuses a read that leaves the section. */
function need(decoder: Decoder, offset: number, length: number, what: string): void {
  if (!fits(decoder.bytes, offset, length) || offset + length > decoder.end) throw corrupt(`${what} at byte ${offset} runs past the end of its section`)
}

/** Reads `length` big-endian bytes as a number. */
function uint(decoder: Decoder, offset: number, length: number, what: string): number {
  need(decoder, offset, length, what)
  let value = 0
  for (let index = 0; index < length; index += 1) value = value * 256 + decoder.bytes[offset + index]!
  return value
}

/** Reads `length` big-endian bytes as a `BigInt`. */
function big(decoder: Decoder, offset: number, length: number, what: string): bigint {
  need(decoder, offset, length, what)
  let value = 0n
  for (let index = 0; index < length; index += 1) value = (value << 8n) | BigInt(decoder.bytes[offset + index]!)
  return value
}

// ─────────────────────────────────────────────────────────────────────────────
// Data section decoding
// ─────────────────────────────────────────────────────────────────────────────

/** A decoded value and the offset just past its last byte. */
interface Decoded {
  readonly value: unknown
  readonly next: number
}

/**
 * Decodes the field starting at `offset`. `depth` counts the pointers followed to reach this field, so a
 * structure whose pointers lead back into itself stops instead of expanding without bound.
 */
function decodeField(decoder: Decoder, offset: number, depth = 0): Decoded {
  need(decoder, offset, 1, 'a field')
  const control = decoder.bytes[offset]!
  const type = control >>> 5
  const size = control & 0x1f
  if (type === 1) {
    if (depth >= MAX_POINTER_HOPS) throw corrupt(`a pointer at byte ${offset} is more than ${MAX_POINTER_HOPS} hops from its record`)
    const target = resolvePointer(decoder, offset, size)
    return { value: decodeField(decoder, target, depth + 1).value, next: pointerNext(offset, size) }
  }
  // Type 0 is the "extended" form: the next byte holds the real type, minus 7.
  const kind = type === 0 ? uint(decoder, offset + 1, 1, 'an extended type byte') + 7 : type
  // For an extended type the size bits alone are the control byte's low five bits, and any bytes they imply follow
  // the extension byte. The extension byte is NOT a size byte, so the payload starts at `offset + 2` and a size of
  // 29, 30 or 31 reads its extra bytes from there.
  const [length, start] = readLength(decoder, size, type === 0 ? offset + 2 : offset + 1, `a field of type ${kind}`)
  // A boolean carries its value in the length bits and has no payload, so the next field starts right after it.
  if (kind === 14) {
    if (length > 1) throw corrupt(`a boolean at byte ${offset} has length ${length}, which is not 0 or 1`)
    return { value: length === 1, next: start }
  }
  // A map and an array carry an entry count, not a byte length, so their end comes from the entries themselves.
  if (kind === 7) return readMap(decoder, start, length, depth)
  if (kind === 11) return readArray(decoder, start, length, depth)
  return { value: decodePayload(decoder, kind, length, start), next: start + length }
}

/**
 * The payload length from the five control bits and, for 29/30/31, the bytes that follow: `29 + n`,
 * `285 + n` and `65 821 + n`. Returns it with the offset where the payload starts. For an extended type the size
 * bits are still the control byte's low five, but `offset` already points past the extension byte.
 */
function readLength(decoder: Decoder, size: number, offset: number, what: string): readonly [number, number] {
  if (size < 29) return [size, offset]
  if (size === 29) return [29 + uint(decoder, offset, 1, what), offset + 1]
  if (size === 30) return [285 + uint(decoder, offset, 2, what), offset + 2]
  return [65_821 + uint(decoder, offset, 3, what), offset + 3]
}

/** Where the field after the pointer at `offset` starts, for a pointer of that size. */
function pointerNext(offset: number, size: number): number {
  return offset + 1 + (size === 0 ? 1 : size === 1 ? 2 : size === 2 ? 3 : 4)
}

/**
 * Follows the pointer at `offset`, whose control byte is `001SSVVV`. Sizes 0, 1 and 2 append one, two and
 * three bytes to the low three bits, with 0, 2048 and 526 336 added; size 3 is a plain 32-bit value and
 * ignores those bits.
 *
 * The format forbids a pointer that lands on another pointer, so a chain is at most one hop: a pointer to a
 * pointer — including one to itself or around a loop — is refused here. That is what makes a crafted pointer
 * loop end in an error rather than in a hang.
 */
function resolvePointer(decoder: Decoder, offset: number, size: number): number {
  const at = offset + 1
  const low = decoder.bytes[offset]! & 0x07
  let target: number
  if (size === 0) target = decoder.base + ((low << 8) | uint(decoder, at, 1, 'a pointer'))
  else if (size === 1) target = decoder.base + 2048 + ((low << 16) | uint(decoder, at, 2, 'a pointer'))
  else if (size === 2) target = decoder.base + 526_336 + low * TWO_POW_24 + uint(decoder, at, 3, 'a pointer')
  else target = decoder.base + uint(decoder, at, 4, 'a pointer')
  if (target < decoder.base || target >= decoder.end) throw corrupt(`a pointer at byte ${offset} reaches byte ${target - decoder.base} of its section, past its end`)
  if (decoder.bytes[target]! >>> 5 === 1) throw corrupt(`a pointer at byte ${offset} lands on another pointer at byte ${target - decoder.base}, which the format forbids`)
  return target
}

// ─────────────────────────────────────────────────────────────────────────────
// Payloads
// ─────────────────────────────────────────────────────────────────────────────

/** Decodes the `length`-byte payload at `offset` as a scalar or string field of `kind`. */
function decodePayload(decoder: Decoder, kind: number, length: number, offset: number): unknown {
  need(decoder, offset, length, `a field of type ${kind}`)
  switch (kind) {
    case 2:
      return decodeText(decoder, offset, length)
    case 3:
      if (length !== 8) throw corrupt(`a double at byte ${offset} is ${length} bytes, not 8`)
      return new DataView(decoder.bytes.buffer, decoder.bytes.byteOffset + offset, 8).getFloat64(0, false)
    case 4:
      return Uint8Array.from(decoder.bytes.subarray(offset, offset + length))
    case 5:
    case 6:
    case 9:
    case 10:
      return unsignedInteger(decoder, kind, offset, length)
    case 8:
      return signed32(decoder, offset, length)
    case 15:
      if (length !== 4) throw corrupt(`a float at byte ${offset} is ${length} bytes, not 4`)
      return new DataView(decoder.bytes.buffer, decoder.bytes.byteOffset + offset, 4).getFloat32(0, false)
    default:
      throw corrupt(`a field of unsupported type ${kind} at byte ${offset}`)
  }
}

/** A UTF-8 string; bytes that are not valid UTF-8 make the file malformed. */
function decodeText(decoder: Decoder, offset: number, length: number): string {
  try {
    return UTF8.decode(decoder.bytes.subarray(offset, offset + length))
  } catch {
    throw corrupt(`a string at byte ${offset} is not valid UTF-8`)
  }
}

/**
 * An unsigned integer. 16- and 32-bit values are a number; 64- and 128-bit values are a `BigInt`, because they
 * do not fit a double exactly. A field longer than its type allows is refused.
 */
function unsignedInteger(decoder: Decoder, kind: number, offset: number, length: number): number | bigint {
  const width = kind === 5 ? 16 : kind === 6 ? 32 : kind === 9 ? 64 : 128
  if (length > width / 8) throw corrupt(`an unsigned ${width}-bit integer at byte ${offset} is ${length} bytes long`)
  if (width <= 32) return uint(decoder, offset, length, `an unsigned ${width}-bit integer`)
  return big(decoder, offset, length, `an unsigned ${width}-bit integer`)
}

/**
 * A signed 32-bit integer in two's complement. A field shorter than four bytes is always positive; at four
 * bytes the left-most bit is the sign.
 */
function signed32(decoder: Decoder, offset: number, length: number): number {
  if (length > 4) throw corrupt(`a signed 32-bit integer at byte ${offset} is ${length} bytes long`)
  const value = uint(decoder, offset, length, 'a signed 32-bit integer')
  return length === 4 && value >= TWO_POW_32 / 2 ? value - TWO_POW_32 : value
}

/** A map of `length` key/value pairs, at least one entry. The keys are always strings. */
function readMap(decoder: Decoder, offset: number, length: number, depth: number): Decoded {
  const map: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  let position = offset
  for (let index = 0; index < length; index += 1) {
    const key = decodeField(decoder, position, depth)
    if (typeof key.value !== 'string') throw corrupt(`a map key at byte ${position} is not a string`)
    if (decoder.uniqueKeys === true && Object.hasOwn(map, key.value)) throw corrupt(`a map repeats the key "${key.value}"`)
    const value = decodeField(decoder, key.next, depth)
    map[key.value] = value.value
    position = value.next
  }
  return { value: map, next: position }
}

/** An array of `length` values. */
function readArray(decoder: Decoder, offset: number, length: number, depth: number): Decoded {
  const values: unknown[] = []
  let position = offset
  for (let index = 0; index < length; index += 1) {
    const item = decodeField(decoder, position, depth)
    values.push(item.value)
    position = item.next
  }
  return { value: values, next: position }
}

// ─────────────────────────────────────────────────────────────────────────────
// Metadata
// ─────────────────────────────────────────────────────────────────────────────

/** The last occurrence of the metadata marker from the end of the file, or `-1`. */
function findMetadataMarker(bytes: Uint8Array): number {
  if (bytes.length < METADATA_MARKER.length) return -1
  const stop = Math.max(0, bytes.length - MAX_METADATA_BYTES)
  for (let index = bytes.length - METADATA_MARKER.length; index >= stop; index -= 1) {
    let matched = true
    for (let offset = 0; offset < METADATA_MARKER.length; offset += 1) {
      if (bytes[index + offset] !== METADATA_MARKER[offset]) {
        matched = false
        break
      }
    }
    if (matched) return index
  }
  return -1
}

/**
 * The metadata map and the offset where the section starts. A pointer inside the metadata counts from the
 * metadata start, not from the data section, so it is decoded over its own slice.
 */
function readMetadataSection(data: Uint8Array): { readonly map: Readonly<Record<string, unknown>>; readonly start: number } {
  const marker = findMetadataMarker(data)
  if (marker < 0) throw corrupt('no MaxMind.com metadata marker was found, so this is not a MaxMind DB file')
  const start = marker + METADATA_MARKER.length
  const slice = data.subarray(start)
  const decoded = decodeField({ bytes: slice, base: 0, end: slice.length, uniqueKeys: true }, 0)
  if (typeof decoded.value !== 'object' || decoded.value === null || Array.isArray(decoded.value) || decoded.value instanceof Uint8Array)
    throw corrupt('the metadata section does not begin with a map')
  return { map: decoded.value as Readonly<Record<string, unknown>>, start }
}

/** A required metadata integer in an inclusive range. `build_epoch` arrives as a `BigInt`. */
function metadataInteger(map: Readonly<Record<string, unknown>>, key: string, max: number): number {
  const value = map[key]
  const count = typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > max) throw corrupt(`the metadata key "${key}" is missing or is not an integer in 0 to ${max}`)
  return count
}

/** A required metadata string. */
function metadataString(map: Readonly<Record<string, unknown>>, key: string): string {
  const value = map[key]
  if (typeof value !== 'string') throw corrupt(`the metadata key "${key}" is missing or is not a string`)
  return value
}

/** The optional `languages` array. */
function metadataLanguages(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) throw corrupt('the metadata key "languages" is not an array of strings')
  return Object.freeze(value as readonly string[])
}

/** The optional `description` map. */
function metadataDescription(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({})
  if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Uint8Array) throw corrupt('the metadata key "description" is not a map')
  const description: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [locale, text] of Object.entries(value)) {
    if (typeof text !== 'string') throw corrupt(`the metadata description "${locale}" is not a string`)
    description[locale] = text
  }
  return Object.freeze(description)
}

/** The metadata map as {@link GeoIpMetadata}; a required key that is missing or out of range is `FCT_E148`. */
function readMetadata(map: Readonly<Record<string, unknown>>): GeoIpMetadata {
  const databaseType = metadataString(map, 'database_type')
  const ipVersion = metadataInteger(map, 'ip_version', 6)
  if (ipVersion !== 4 && ipVersion !== 6) throw corrupt(`the metadata key "ip_version" is ${ipVersion}, not 4 or 6`)
  const recordSize = metadataInteger(map, 'record_size', 32)
  if (recordSize !== 24 && recordSize !== 28 && recordSize !== 32) throw corrupt(`the metadata key "record_size" is ${recordSize}, not 24, 28 or 32`)
  return {
    databaseType,
    ipVersion,
    nodeCount: metadataInteger(map, 'node_count', TWO_POW_32 - 1),
    recordSize,
    buildEpoch: metadataInteger(map, 'build_epoch', Number.MAX_SAFE_INTEGER),
    languages: metadataLanguages(map.languages),
    description: metadataDescription(map.description),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The search tree
// ─────────────────────────────────────────────────────────────────────────────

/** Bytes of one node, per record size. */
const NODE_BYTES: Readonly<Record<24 | 28 | 32, number>> = { 24: 6, 28: 7, 32: 8 }

/**
 * The left and right records of the search tree node at `node`. Records are big-endian. A 28-bit node is
 * `[A B C S][D E F]`, where the shared byte `S` holds bits 27..24 of both records: its high nibble for the left
 * record and its low nibble for the right one.
 */
function readNode(decoder: Decoder, node: number, recordSize: 24 | 28 | 32): readonly [number, number] {
  const offset = node * NODE_BYTES[recordSize]
  need(decoder, offset, NODE_BYTES[recordSize], `search tree node ${node}`)
  if (recordSize === 24) return [uint(decoder, offset, 3, 'a 24-bit record'), uint(decoder, offset + 3, 3, 'a 24-bit record')]
  if (recordSize === 32) return [uint(decoder, offset, 4, 'a 32-bit record'), uint(decoder, offset + 4, 4, 'a 32-bit record')]
  const shared = decoder.bytes[offset + 3]!
  const left = (shared & 0xf0) * TWO_POW_24 + uint(decoder, offset, 3, 'a 28-bit record')
  const right = (shared & 0x0f) * TWO_POW_24 + uint(decoder, offset + 4, 3, 'a 28-bit record')
  return [left, right]
}

/** Bits of the address, most significant first, one per tree level. */
function addressBits(ip: string, ipVersion: 4 | 6): Uint8Array | undefined {
  const text = ip.trim()
  const family = isIP(text)
  if (family === 4) {
    const octets = parseIpv4(text)
    if (octets === undefined) return undefined
    const bits = toBits(octets, 32)
    if (ipVersion === 4) return bits
    // An IPv4 address in an IPv6 tree sits in the lowest 32 bits of the 128-bit space, so the 96 zero
    // branches above it are walked first; MaxMind's own databases alias that path to the IPv4 subtree.
    const padded = new Uint8Array(128)
    padded.set(bits, 96)
    return padded
  }
  // An IPv6 address has no place in an IPv4-only tree: it is never found.
  if (family !== 6 || ipVersion === 4) return undefined
  const bytes = parseIpv6(text)
  return bytes === undefined ? undefined : toBits(bytes, 128)
}

/** The bits of `bytes`, most significant first, one byte each. */
function toBits(bytes: ArrayLike<number>, length: number): Uint8Array {
  const bits = new Uint8Array(length)
  for (let index = 0; index < bytes.length; index += 1) for (let bit = 0; bit < 8; bit += 1) bits[index * 8 + bit] = (bytes[index]! >>> (7 - bit)) & 1
  return bits
}

/** Four dotted decimal octets, each 0-255 with no leading zero. */
function parseIpv4(text: string): readonly number[] | undefined {
  const parts = text.split('.')
  if (parts.length !== 4) return undefined
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined
    const value = Number(part)
    if (value > 255) return undefined
    octets.push(value)
  }
  return octets
}

/** An IPv6 address in any RFC 4291 text form (with `::` compression and an embedded IPv4 tail), as 16 bytes. */
function parseIpv6(text: string): Uint8Array | undefined {
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const head = groupBytes(halves[0] ?? '', false)
  if (head === undefined) return undefined
  if (halves.length === 1) return head.length === 16 ? head : undefined
  const tail = groupBytes(halves[1] ?? '', true)
  if (tail === undefined || head.length + tail.length > 15) return undefined
  const bytes = new Uint8Array(16)
  bytes.set(head, 0)
  bytes.set(tail, 16 - tail.length)
  return bytes
}

/** The bytes of a colon-separated group list; the last group of a compressed tail may be dotted IPv4. */
function groupBytes(text: string, trailing: boolean): Uint8Array | undefined {
  if (text === '') return new Uint8Array(0)
  const groups = text.split(':')
  const bytes: number[] = []
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!
    if (trailing && index === groups.length - 1 && group.includes('.')) {
      const octets = parseIpv4(group)
      if (octets === undefined) return undefined
      bytes.push(...octets)
      continue
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined
    const value = Number.parseInt(group, 16)
    bytes.push(value >>> 8, value & 0xff)
  }
  return Uint8Array.from(bytes)
}

/** Walks the tree and returns the record value the lookup ends on: a node number, `nodeCount`, or a data record. */
function search(decoder: Decoder, metadata: GeoIpMetadata, bits: Uint8Array): number {
  const { nodeCount, recordSize } = metadata
  let node = 0
  let index = 0
  while (node < nodeCount) {
    if (index >= bits.length) throw corrupt(`the search tree reaches a node at bit ${index}, past the end of a ${bits.length}-bit address`)
    node = readNode(decoder, node, recordSize)[bits[index]!]!
    index += 1
  }
  return node
}

// ─────────────────────────────────────────────────────────────────────────────
// Records
// ─────────────────────────────────────────────────────────────────────────────

/** True for a decoded map (and not for an array or a byte string). */
function isMap(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array)
}

/** A nested map of a record, or `undefined`. */
function mapField(record: Readonly<Record<string, unknown>>, key: string): Readonly<Record<string, unknown>> | undefined {
  const value = Object.hasOwn(record, key) ? record[key] : undefined
  return isMap(value) ? value : undefined
}

/** A string of a record, or `undefined`. */
function stringField(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = Object.hasOwn(record, key) ? record[key] : undefined
  return typeof value === 'string' ? value : undefined
}

/** A finite number of a record, or `undefined`. */
function numberField(record: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = Object.hasOwn(record, key) ? record[key] : undefined
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** The name in the `names` map of `record` for `locale`, or `undefined`. */
function nameIn(record: Readonly<Record<string, unknown>>, locale: string): string | undefined {
  const names = mapField(record, 'names')
  return names === undefined ? undefined : stringField(names, locale)
}

/** A country or subdivision from its `iso_code` and localized name; `undefined` when it has no `iso_code`. */
function readPlace(record: Readonly<Record<string, unknown>>, locale: string): GeoPlace | undefined {
  const isoCode = stringField(record, 'iso_code')
  return isoCode === undefined ? undefined : { isoCode, name: nameIn(record, locale) }
}

/** The subdivisions of a record, largest first. */
function readSubdivisions(record: Readonly<Record<string, unknown>>, locale: string): readonly GeoPlace[] {
  const value = Object.hasOwn(record, 'subdivisions') ? record.subdivisions : undefined
  if (!Array.isArray(value)) return []
  const subdivisions: GeoPlace[] = []
  for (const entry of value) {
    if (!isMap(entry)) continue
    subdivisions.push({ isoCode: stringField(entry, 'iso_code') ?? '', name: nameIn(entry, locale) })
  }
  return subdivisions
}

/** The {@link GeoCity} a raw record describes. */
function readCity(record: MmdbRecord, locale: string): GeoCity {
  const country = mapField(record, 'country')
  const city = mapField(record, 'city')
  const location = mapField(record, 'location')
  const postal = mapField(record, 'postal')
  return {
    name: city === undefined ? undefined : nameIn(city, locale),
    postalCode: postal === undefined ? undefined : stringField(postal, 'code'),
    timeZone: location === undefined ? undefined : stringField(location, 'time_zone'),
    latitude: location === undefined ? undefined : numberField(location, 'latitude'),
    longitude: location === undefined ? undefined : numberField(location, 'longitude'),
    country: country === undefined ? undefined : readPlace(country, locale),
    subdivisions: readSubdivisions(record, locale),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Opens a database from its bytes. Throws {@link FactoriaError} `FCT_E148` when the buffer is not a
 * well-formed MaxMind DB file; a later read of a corrupt record throws it too.
 */
export function readGeoIp(data: Uint8Array): GeoIpReader {
  if (!(data instanceof Uint8Array)) throw corrupt('readGeoIp takes a Uint8Array')
  const section = readMetadataSection(data)
  const metadata = readMetadata(section.map)
  const treeBytes = metadata.nodeCount * NODE_BYTES[metadata.recordSize]
  if (treeBytes + DATA_SECTION_SEPARATOR > section.start) throw corrupt(`the search tree claims ${treeBytes} bytes, which does not fit before the metadata at byte ${section.start}`)
  const decoder: Decoder = { bytes: data, base: treeBytes + DATA_SECTION_SEPARATOR, end: section.start }

  /** The record `offset` bytes into the data section. A record value is `node_count + 16 + offset`. */
  const recordAt = (offset: number): MmdbRecord => {
    const value = decodeField(decoder, decoder.base + offset).value
    if (!isMap(value)) throw corrupt(`the record at byte ${offset} of the data section is not a map`)
    return value
  }

  /** The record for `ip`, or `undefined` when the database has none. */
  const find = (ip: string): MmdbRecord | undefined => {
    if (typeof ip !== 'string') return undefined
    const bits = addressBits(ip, metadata.ipVersion)
    if (bits === undefined) return undefined
    // The walk stops at the first record that is not a node, so it cannot end inside the tree: a value below
    // node_count at that point would have been followed as a node.
    const record = search(decoder, metadata, bits)
    if (record === metadata.nodeCount) return undefined
    // Record values node_count + 1 to node_count + 15 are invalid: the first data value starts 16 past node_count.
    const offset = record - metadata.nodeCount - DATA_SECTION_SEPARATOR
    if (offset < 0) throw corrupt(`the search tree holds the record value ${record}, which addresses the separator rather than the data section`)
    return recordAt(offset)
  }

  return {
    metadata,
    lookup: find,
    country(ip, options = {}) {
      const record = find(ip)
      const country = record === undefined ? undefined : mapField(record, 'country')
      return country === undefined ? undefined : readPlace(country, options.locale ?? 'en')
    },
    city(ip, options = {}) {
      const record = find(ip)
      return record === undefined ? undefined : readCity(record, options.locale ?? 'en')
    },
  }
}

/**
 * Reads a database file and opens it, so later requests read it without touching the disk again. A read
 * failure is {@link FactoriaError} `FCT_E148`, like a malformed file.
 */
export async function openGeoIp(path: string): Promise<GeoIpReader> {
  let data: Uint8Array
  try {
    data = await readFile(path)
  } catch (error) {
    throw new FactoriaError('FCT_E148', `The MaxMind DB file could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  return readGeoIp(data)
}

/**
 * Route middleware: looks the client IP up and stores the {@link GeoCity} (or `undefined`) on
 * `ctx.state[stateKey ?? 'geo']`.
 *
 * The client IP comes from `ctx.clientIp`, which the HTTP kernel already resolves from the socket peer, or from
 * the first `X-Forwarded-For` hop only when that peer is a trusted proxy (`trustProxy`). Failing that, a
 * `remoteAddress` on a socket the context carries — `ctx.socket` or `ctx.request.socket`, for a driver that
 * exposes it, which `@factoria-js/http`'s node driver does not — is used. An IPv4-mapped peer such as
 * `::ffff:1.1.1.1` is read as `1.1.1.1`, the form `@factoria-js/http` itself compares addresses in.
 *
 * When none of those is present — an in-process `kernel.fetch` request has no socket — `undefined` is stored,
 * unless `trustForwardedFor` is set, which reads `X-Forwarded-For` directly.
 */
export function geoIp(
  reader: GeoIpReader,
  options: GeoLookupOptions & {
    /** Key on `ctx.state` the {@link GeoCity} is stored under. Default `geo`. */
    readonly stateKey?: string
    /**
     * Read the first `X-Forwarded-For` hop yourself when the context has no client address. Unsafe without a
     * trusted proxy: any client can send that header, so leave it off unless a proxy you control sets it.
     */
    readonly trustForwardedFor?: boolean
  } = {},
): Middleware {
  const stateKey = options.stateKey ?? 'geo'
  const lookup = options.locale === undefined ? undefined : { locale: options.locale }
  const trusted = options.trustForwardedFor === true
  return async (ctx: HttpContext, next) => {
    const ip = clientAddress(ctx, trusted)
    ctx.state[stateKey] = ip === undefined ? undefined : reader.city(ip, lookup)
    return next()
  }
}

/** The part of a driver's socket the fallback reads, and the contexts that may carry one. */
interface SocketCarrier {
  /** The peer address of the socket. */
  readonly remoteAddress?: unknown
  /** The socket itself, when the carrier is a request-like object. */
  readonly socket?: SocketCarrier
}

/** A peer address with an IPv4-mapped IPv6 form (`::ffff:1.1.1.1`) reduced to its dotted IPv4 form. */
function normalizePeer(address: string): string | undefined {
  const lower = address.trim().toLowerCase()
  if (lower === '') return undefined
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)
  return mapped?.[1] ?? lower
}

/** `ctx.clientIp`, else a socket address on the context, else — only when explicitly trusted — the first forwarded hop. */
function clientAddress(ctx: HttpContext, trustForwardedFor: boolean): string | undefined {
  if (typeof ctx.clientIp === 'string') {
    const peer = normalizePeer(ctx.clientIp)
    if (peer !== undefined) return peer
  }
  const carrier = ctx as unknown as SocketCarrier & { readonly request?: SocketCarrier }
  const socket = carrier.socket?.remoteAddress ?? carrier.request?.socket?.remoteAddress
  if (typeof socket === 'string') {
    const peer = normalizePeer(socket)
    if (peer !== undefined) return peer
  }
  if (!trustForwardedFor) return undefined
  const forwarded = ctx.request.headers.get('x-forwarded-for')?.split(',')[0]
  return forwarded === undefined ? undefined : normalizePeer(forwarded)
}
```
