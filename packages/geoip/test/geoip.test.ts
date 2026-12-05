/**
 * Tests for `@factoria-js/geoip` against hand-built MaxMind DB bytes: a writer in this file encodes the data
 * section, the search tree, the separator and the metadata, so the reader is exercised on real files rather
 * than on a mock.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { geoIp, openGeoIp, readGeoIp } from '../src/index.ts'
import type { GeoCity } from '../src/index.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Data section writer
// ─────────────────────────────────────────────────────────────────────────────

type Data = string | number | boolean | Uint8Array | readonly Data[] | { readonly [key: string]: Data }

/** An encoded field: its bytes and the offset inside them where its payload starts. */
interface Encoded {
  readonly bytes: readonly number[]
  readonly payload: number
}

const text = (value: string): number[] => [...new TextEncoder().encode(value)]

/** The control byte and any length bytes of a field of `type` with payload `length`. */
function header(type: number, length: number): { readonly bytes: number[]; readonly size: number } {
  const extended = type > 7
  const kind = extended ? [type - 7] : []
  if (length < 29) return { bytes: [(extended ? 0 : type) * 32 + length, ...kind], size: kind.length + 1 }
  const marker = length < 29 + 256 ? 29 : length < 285 + 65_536 ? 30 : 31
  const extra =
    marker === 29 ? [length - 29] : marker === 30 ? [(length - 285) >> 8, (length - 285) & 0xff] : [(length - 65_821) >> 16, ((length - 65_821) >> 8) & 0xff, (length - 65_821) & 0xff]
  return { bytes: [(extended ? 0 : type) * 32 + marker, ...kind, ...extra], size: kind.length + 1 + extra.length }
}

/** Encodes a value as a data section field. */
function encode(value: Data): Encoded {
  if (typeof value === 'string') {
    const payload = text(value)
    const head = header(2, payload.length)
    return { bytes: [...head.bytes, ...payload], payload: head.size }
  }
  if (typeof value === 'boolean') {
    const head = header(14, value ? 1 : 0)
    return { bytes: head.bytes, payload: head.size }
  }
  if (typeof value === 'number') return Number.isInteger(value) ? (value < 0 ? encodeSigned32(value) : encodeInteger(value)) : encodeDouble(value)
  if (value instanceof Uint8Array) {
    const head = header(4, value.length)
    return { bytes: [...head.bytes, ...value], payload: head.size }
  }
  if (Array.isArray(value)) {
    const entries = value.flatMap((item) => encode(item).bytes)
    const head = header(11, value.length)
    return { bytes: [...head.bytes, ...entries], payload: head.size }
  }
  const pairs = Object.entries(value).flatMap(([key, item]) => [...encode(key).bytes, ...encode(item).bytes])
  const head = header(7, Object.keys(value).length)
  return { bytes: [...head.bytes, ...pairs], payload: head.size }
}

/** A non-negative integer in as few bytes as hold it: type 5 (uint16) below 65 536, else type 6 (uint32). */
function encodeInteger(value: number): Encoded {
  assert.ok(Number.isInteger(value) && value >= 0, `not a non-negative integer: ${value}`)
  const width = value < 256 ? 1 : value < 65_536 ? 2 : value < 2 ** 24 ? 3 : 4
  const payload = Array.from({ length: width }, (_, index) => Math.floor(value / 256 ** (width - 1 - index)) % 256)
  const head = header(value < 65_536 ? 5 : 6, width)
  return { bytes: [...head.bytes, ...payload], payload: head.size }
}

/** A negative 32-bit integer in two's complement (type 8), always written in four bytes so the sign bit is set. */
function encodeSigned32(value: number): Encoded {
  assert.ok(value >= -(2 ** 31) && value < 0, `not a negative 32-bit integer: ${value}`)
  const head = header(8, 4)
  const bits = value + 2 ** 32
  return { bytes: [...head.bytes, ...Array.from({ length: 4 }, (_, index) => Math.floor(bits / 256 ** (3 - index)) % 256)], payload: head.size }
}

/** An IEEE-754 double (type 3). */
function encodeDouble(value: number): Encoded {
  const buffer = new ArrayBuffer(8)
  new DataView(buffer).setFloat64(0, value, false)
  const head = header(3, 8)
  return { bytes: [...head.bytes, ...new Uint8Array(buffer)], payload: head.size }
}

/** A pointer to `offset` of the data section, in the narrowest of the four encodings that reaches it. */
function pointer(offset: number): number[] {
  if (offset < 2048) return [0x20 | (offset >> 8), offset & 0xff]
  if (offset < 526_336) return [0x28 | ((offset - 2048) >> 16), ((offset - 2048) >> 8) & 0xff, (offset - 2048) & 0xff]
  return [0x38, ((offset - 526_336) >> 24) & 0xff, ((offset - 526_336) >> 16) & 0xff, ((offset - 526_336) >> 8) & 0xff, (offset - 526_336) & 0xff]
}

// ─────────────────────────────────────────────────────────────────────────────
// Database writer
// ─────────────────────────────────────────────────────────────────────────────

/** Bytes of one node for a record size. */
const nodeBytes = (recordSize: 24 | 28 | 32): number => (recordSize === 24 ? 6 : recordSize === 28 ? 7 : 8)

const marker = Uint8Array.of(0xab, 0xcd, 0xef, ...text('MaxMind.com'))

interface AssembleOptions {
  readonly recordSize: 24 | 28 | 32
  readonly ipVersion: 4 | 6
  /** The two records of each node; a value below the node count is a node, `nodeCount` is "not found". */
  readonly nodes: readonly (readonly [number, number])[]
  /** The data section, without its 16-byte separator. */
  readonly data: Uint8Array
  /** The metadata map; defaults to a valid one describing this database. */
  readonly metadata?: Data
  /** Metadata bytes already encoded, for a map a helper could not build (a repeated key). */
  readonly rawMetadata?: readonly number[]
  /** Omit the metadata marker and map, to test what a file without them does. */
  readonly withoutMetadata?: boolean
}

/** Assembles a complete database file. */
function assemble(options: AssembleOptions): Uint8Array {
  const size = nodeBytes(options.recordSize)
  const tree = new Uint8Array(options.nodes.length * size)
  const view = new DataView(tree.buffer)
  options.nodes.forEach(([left, right], index) => {
    const at = index * size
    if (options.recordSize === 24) {
      view.setUint8(at, (left >> 16) & 0xff)
      view.setUint8(at + 1, (left >> 8) & 0xff)
      view.setUint8(at + 2, left & 0xff)
      view.setUint8(at + 3, (right >> 16) & 0xff)
      view.setUint8(at + 4, (right >> 8) & 0xff)
      view.setUint8(at + 5, right & 0xff)
    } else if (options.recordSize === 32) {
      view.setUint32(at, left, false)
      view.setUint32(at + 4, right, false)
    } else {
      // `[A B C S][D E F]`: S holds bits 27..24 of both records, high nibble for the left one.
      view.setUint8(at, (left >> 16) & 0xff)
      view.setUint8(at + 1, (left >> 8) & 0xff)
      view.setUint8(at + 2, left & 0xff)
      view.setUint8(at + 3, (((left >> 20) & 0xf) << 4) | ((right >> 24) & 0xf))
      view.setUint8(at + 4, (right >> 16) & 0xff)
      view.setUint8(at + 5, (right >> 8) & 0xff)
      view.setUint8(at + 6, right & 0xff)
    }
  })
  const metadata = options.metadata ?? {
    node_count: options.nodes.length,
    record_size: options.recordSize,
    ip_version: options.ipVersion,
    database_type: 'Test-City',
    build_epoch: 1_700_000_000,
    languages: ['en', 'de'],
    description: { en: 'Test database' },
  }
  const tail = options.withoutMetadata === true ? new Uint8Array(0) : Uint8Array.from([...marker, ...(options.rawMetadata ?? encode(metadata).bytes)])
  const bytes = new Uint8Array(tree.length + 16 + options.data.length + tail.length)
  bytes.set(tree, 0)
  bytes.set(options.data, tree.length + 16)
  bytes.set(tail, tree.length + 16 + options.data.length)
  return bytes
}

/**
 * The nodes of a chain: node `i` follows `bits[i]` to node `i + 1`, and the last node's chosen record is `leaf`.
 * The other record of each node is `nodeCount`, so an address that branches off is not found.
 */
function chain(bits: readonly number[], nodeCount: number, leaf: number): (readonly [number, number])[] {
  return Array.from({ length: nodeCount }, (_, index): readonly [number, number] => {
    const last = index === nodeCount - 1
    const chosen = last ? leaf : index + 1
    return bits[index] === 0 ? [chosen, nodeCount] : [nodeCount, chosen]
  })
}

/** The bits of an IPv4 address, and of an IPv6 address as 96 zero bits then the IPv4 bits. */
function ipv4Bits(address: readonly [number, number, number, number]): number[] {
  return address.flatMap((octet) => Array.from({ length: 8 }, (_, bit) => (octet >>> (7 - bit)) & 1))
}

const SYDNEY: Data = {
  country: { iso_code: 'AU', names: { en: 'Australia', de: 'Australien' } },
  city: { names: { en: 'Sydney' } },
  location: { latitude: -33.86, longitude: 151.2, time_zone: 'Australia/Sydney' },
  postal: { code: '2000' },
  subdivisions: [{ iso_code: 'NSW', names: { en: 'New South Wales' } }],
}

/** The data section of the sample record, and the record's offset in it. */
const sampleData = new Uint8Array(encode(SYDNEY).bytes)

/**
 * A six-node IPv4 database holding 1.1.1.1 in the /6 network `0.0.0.0/6`. The tree follows the six zero bits of
 * 1.1.1.1; 8.8.8.8 branches off at bit 4 and is not found.
 */
function sampleDatabase(recordSize: 24 | 28 | 32 = 24): Uint8Array {
  const nodes = chain([0, 0, 0, 0, 0, 0], 6, 6 + 16 + 0)
  return assemble({ recordSize, ipVersion: 4, nodes, data: sampleData })
}

const database = sampleDatabase()
const reader = readGeoIp(database)

/** Asserts that `run` throws `FCT_E148`, and returns the error. */
function throws148(run: () => unknown): FactoriaError {
  let caught: unknown
  try {
    run()
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof FactoriaError, `expected a FactoriaError, got ${String(caught)}`)
  assert.equal(caught.code, 'FCT_E148')
  return caught
}

// ─────────────────────────────────────────────────────────────────────────────
// Metadata
// ─────────────────────────────────────────────────────────────────────────────

test('readGeoIp parses the metadata section', () => {
  const metadata = reader.metadata
  assert.equal(metadata.databaseType, 'Test-City')
  assert.equal(metadata.ipVersion, 4)
  assert.equal(metadata.nodeCount, 6)
  assert.equal(metadata.recordSize, 24)
  assert.equal(metadata.buildEpoch, 1_700_000_000)
  assert.deepEqual(metadata.languages, ['en', 'de'])
  assert.deepEqual({ ...metadata.description }, { en: 'Test database' })
})

test('a file without the metadata marker is refused', () => {
  throws148(() => readGeoIp(assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0], 1, 1), data: new Uint8Array(0), withoutMetadata: true })))
})

test('a metadata map missing a required key is refused', () => {
  const nodes = chain([0, 0, 0, 0, 0, 0], 6, 22)
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes, data: sampleData, metadata: { ip_version: 4, record_size: 24, node_count: 6, build_epoch: 1 } })
  throws148(() => readGeoIp(bytes))
})

// ─────────────────────────────────────────────────────────────────────────────
// Lookup
// ─────────────────────────────────────────────────────────────────────────────

test('lookup returns the record of a present address', () => {
  const record = reader.lookup('1.1.1.1')
  assert.ok(record !== undefined)
  assert.deepEqual({ isoCode: (record.country as { iso_code: string }).iso_code, name: ((record.city as { names: { en: string } }).names.en) }, { isoCode: 'AU', name: 'Sydney' })
})

test('lookup returns undefined for an address the database does not hold', () => {
  assert.equal(reader.lookup('8.8.8.8'), undefined)
  assert.equal(reader.lookup('255.255.255.255'), undefined)
})

test('lookup returns undefined for text that is not an address', () => {
  assert.equal(reader.lookup('not-an-address'), undefined)
  assert.equal(reader.lookup(''), undefined)
  assert.equal(reader.lookup('1.1.1.256'), undefined)
})

test('country() reads country.iso_code and country.names[locale]', () => {
  assert.deepEqual(reader.country('1.1.1.1'), { isoCode: 'AU', name: 'Australia' })
  assert.deepEqual(reader.country('1.1.1.1', { locale: 'de' }), { isoCode: 'AU', name: 'Australien' })
  assert.equal(reader.country('8.8.8.8'), undefined)
})

test('a name the locale does not carry is undefined', () => {
  const country = reader.country('1.1.1.1', { locale: 'ja' })
  assert.deepEqual(country, { isoCode: 'AU', name: undefined })
  const city = reader.city('1.1.1.1', { locale: 'ja' })
  assert.equal(city?.name, undefined)
  assert.equal(city?.country?.name, undefined)
  assert.equal(city?.subdivisions[0]?.name, undefined)
})

test('city() reads the city, postal, location and subdivisions', () => {
  const city = reader.city('1.1.1.1')
  assert.deepEqual(city, {
    name: 'Sydney',
    postalCode: '2000',
    timeZone: 'Australia/Sydney',
    latitude: -33.86,
    longitude: 151.2,
    country: { isoCode: 'AU', name: 'Australia' },
    subdivisions: [{ isoCode: 'NSW', name: 'New South Wales' }],
  })
})

test('city() is undefined for an address the database does not hold', () => {
  assert.equal(reader.city('8.8.8.8'), undefined)
})

// ─────────────────────────────────────────────────────────────────────────────
// Record sizes and address families
// ─────────────────────────────────────────────────────────────────────────────

test('the 28-bit and 32-bit node layouts find the same record', () => {
  for (const recordSize of [28, 32] as const) {
    const sized = readGeoIp(sampleDatabase(recordSize))
    assert.equal(sized.metadata.recordSize, recordSize)
    assert.equal(sized.city('1.1.1.1')?.name, 'Sydney', `record size ${recordSize}`)
    assert.equal(sized.lookup('8.8.8.8'), undefined, `record size ${recordSize}`)
  }
})

test('an IPv4 address in an IPv6 database walks the 96 zero bits above it', () => {
  const bits = [...Array<number>(96).fill(0), ...ipv4Bits([1, 1, 1, 1])]
  const nodes = chain(bits, 128, 128 + 16 + 0)
  const ipv6 = readGeoIp(assemble({ recordSize: 24, ipVersion: 6, nodes, data: sampleData }))
  assert.equal(ipv6.metadata.ipVersion, 6)
  assert.equal(ipv6.city('1.1.1.1')?.name, 'Sydney')
  // A different IPv4 address branches off the chain and is not found.
  assert.equal(ipv6.lookup('8.8.8.8'), undefined)
})

test('an IPv6 address in an IPv4 database is never found', () => {
  assert.equal(reader.lookup('2606:4700::1'), undefined)
  assert.equal(reader.lookup('::ffff:1.1.1.1'), undefined)
})

// ─────────────────────────────────────────────────────────────────────────────
// Bounds checks, pointers and corruption
// ─────────────────────────────────────────────────────────────────────────────

test('a truncated buffer throws FCT_E148', () => {
  throws148(() => readGeoIp(database.subarray(0, 40)))
  throws148(() => readGeoIp(database.subarray(0, database.length - 4)))
  throws148(() => readGeoIp(new Uint8Array(0)))
})

test('a search tree larger than the file throws FCT_E148', () => {
  const bytes = assemble({
    recordSize: 24,
    ipVersion: 4,
    nodes: chain([0, 0, 0, 0, 0, 0], 6, 22),
    data: sampleData,
    metadata: { node_count: 100_000, record_size: 24, ip_version: 4, database_type: 'Test', build_epoch: 1 },
  })
  throws148(() => readGeoIp(bytes))
})

test('a pointer that lands on another pointer is refused', () => {
  // The record at offset 0 is a pointer to offset 0: it points at itself.
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0, 0, 0, 0, 0, 0], 6, 22), data: Uint8Array.from(pointer(0)) })
  const looping = readGeoIp(bytes)
  // The file is well formed until the lookup reaches the loop; the loop then ends in FCT_E148, not a hang.
  throws148(() => looping.lookup('1.1.1.1'))
})

test('a two-step pointer loop terminates in FCT_E148', () => {
  // Offset 0 points at 2, and offset 2 points back at 0.
  const data = Uint8Array.from([...pointer(2), ...pointer(0)])
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0, 0, 0, 0, 0, 0], 6, 22), data })
  const looping = readGeoIp(bytes)
  const started = Date.now()
  throws148(() => looping.lookup('1.1.1.1'))
  assert.ok(Date.now() - started < 1000, 'the lookup must end at once')
})

test('a pointer cycle that nests through containers stops at 16 hops', () => {
  // Offset 0 is a one-entry map whose value is a pointer back to offset 0: not a pointer-to-pointer, so only
  // the hop cap ends it. The structure grows one map per hop and then throws.
  const data = Uint8Array.from([0xa1, 0x61, ...pointer(0)])
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0, 0, 0, 0, 0, 0], 6, 22), data })
  const nesting = readGeoIp(bytes)
  const started = Date.now()
  throws148(() => nesting.lookup('1.1.1.1'))
  assert.ok(Date.now() - started < 1000, 'the lookup must end at once')
})

test('a pointer past the end of the data section is refused', () => {
  const data = Uint8Array.from(pointer(4095))
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0, 0, 0, 0, 0, 0], 6, 22), data })
  const beyond = readGeoIp(bytes)
  throws148(() => beyond.lookup('1.1.1.1'))
})

test('a metadata map that repeats a key is refused', () => {
  // node_count twice: two readers, one taking the first value and one the last, would disagree.
  const repeated = [
    0xe2,
    ...encode('node_count').bytes,
    ...encode(6).bytes,
    ...encode('node_count').bytes,
    ...encode(6).bytes,
  ]
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0, 0, 0, 0, 0, 0], 6, 22), data: sampleData, rawMetadata: repeated })
  throws148(() => readGeoIp(bytes))
})

test('every data type decodes', () => {
  // The writer has no float helper (a JavaScript number is written as a double), so 2.5 is encoded here: the
  // extended form of type 15 with a four-byte IEEE-754 binary32 payload.
  const floatField = [...header(15, 4).bytes, 0x40, 0x20, 0x00, 0x00]
  const entries = [
    ...encode('boolean').bytes,
    ...encode(true).bytes,
    ...encode('unsigned16').bytes,
    ...encode(513).bytes,
    ...encode('unsigned32').bytes,
    ...encode(70_000).bytes,
    ...encode('signed32').bytes,
    ...encode(-2).bytes,
    ...encode('double').bytes,
    ...encode(1.5).bytes,
    ...encode('float').bytes,
    ...floatField,
    ...encode('bytes').bytes,
    ...encode(Uint8Array.of(1, 2, 3)).bytes,
    ...encode('array').bytes,
    ...encode([1, 'two', false]).bytes,
    ...encode('map').bytes,
    ...encode({ nested: 'yes' }).bytes,
  ]
  const data = Uint8Array.from([...header(7, 9).bytes, ...entries])
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0, 0, 0, 0, 0, 0], 6, 22), data })
  const record = readGeoIp(bytes).lookup('1.1.1.1')
  assert.ok(record !== undefined)
  assert.equal(record.boolean, true)
  assert.equal(record.unsigned16, 513)
  assert.equal(record.unsigned32, 70_000)
  assert.equal(record.signed32, -2)
  assert.equal(record.double, 1.5)
  assert.equal(record.float, 2.5)
  assert.deepEqual(Array.from(record.bytes as Uint8Array), [1, 2, 3])
  assert.deepEqual(record.array, [1, 'two', false])
  assert.deepEqual({ ...(record.map as object) }, { nested: 'yes' })
})

test('a data section truncated mid-record throws FCT_E148', () => {
  // The record advertised at offset 0 is a map of 5 pairs, but only its first key byte is present.
  const bytes = assemble({ recordSize: 24, ipVersion: 4, nodes: chain([0, 0, 0, 0, 0, 0], 6, 22), data: Uint8Array.of(0xe5, 0x02) })
  const cut = readGeoIp(bytes)
  throws148(() => cut.lookup('1.1.1.1'))
})

// ─────────────────────────────────────────────────────────────────────────────
// openGeoIp
// ─────────────────────────────────────────────────────────────────────────────

test('openGeoIp reads a file and openGeoIp reports a missing file as FCT_E148', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-geoip-'))
  try {
    const file = join(dir, 'test.mmdb')
    await writeFile(file, database)
    const opened = await openGeoIp(file)
    assert.equal(opened.metadata.databaseType, 'Test-City')
    assert.equal(opened.city('1.1.1.1')?.name, 'Sydney')
    const failure = await openGeoIp(join(dir, 'absent.mmdb')).catch((error: unknown) => error)
    assert.ok(failure instanceof FactoriaError)
    assert.equal(failure.code, 'FCT_E148')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────────────────────────────────────

/** A minimal context: the middleware reads `clientIp`, `request.headers` and `state`. */
function context(clientIp: string | undefined, forwarded?: string): HttpContext {
  const headers = new Headers()
  if (forwarded !== undefined) headers.set('x-forwarded-for', forwarded)
  return { clientIp, state: Object.create(null) as Record<string, unknown>, request: new Request('http://localhost/', { headers }) } as unknown as HttpContext
}

const next = async (): Promise<Response> => new Response('ok')

test('geoIp stores the city of ctx.clientIp on ctx.state.geo', async () => {
  const ctx = context('1.1.1.1')
  const response = await geoIp(reader)(ctx, next)
  assert.equal(response.status, 200)
  const city = ctx.state.geo as GeoCity
  assert.equal(city.name, 'Sydney')
  assert.equal(city.country?.isoCode, 'AU')
})

test('geoIp stores undefined when the context has no client address', async () => {
  const ctx = context(undefined, '1.1.1.1')
  await geoIp(reader)(ctx, next)
  assert.equal(ctx.state.geo, undefined)
})

test('geoIp honours stateKey and locale', async () => {
  const ctx = context('1.1.1.1')
  await geoIp(reader, { stateKey: 'city', locale: 'de' })(ctx, next)
  assert.equal(ctx.state.geo, undefined)
  assert.equal((ctx.state.city as GeoCity).country?.name, 'Australien')
})

test('geoIp reads x-forwarded-for only when trustForwardedFor is on', async () => {
  const trusted = context(undefined, '1.1.1.1, 10.0.0.1')
  await geoIp(reader, { trustForwardedFor: true })(trusted, next)
  assert.equal((trusted.state.geo as GeoCity).name, 'Sydney')

  const untrusted = context(undefined, '1.1.1.1')
  await geoIp(reader)(untrusted, next)
  assert.equal(untrusted.state.geo, undefined)
})
