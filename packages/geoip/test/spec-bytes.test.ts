/**
 * Byte sequences written by hand from the MaxMind DB spec v2.0 (MaxMind-DB-spec.md), not produced by the test
 * writer, so the decoder is checked against the format rather than against its own encoder.
 *
 * Extended types: the control byte's type bits are 0, and the next byte is the type number minus 7
 * (int32 = 8 → 1, uint64 = 9 → 2, uint128 = 10 → 3, array = 11 → 4, bool = 14 → 7, float = 15 → 8).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { Decoder } from '../src/decoder.ts'
import { readGeoIp } from '../src/index.ts'
import type { MmdbRecord } from '../src/index.ts'

const MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1')

/** Decodes the value at offset 0 of a data section made of `bytes`. */
function decodeBytes(...bytes: number[]) {
  const buf = Buffer.from(bytes)
  return new Decoder(buf, 0, buf.length).decode(0)
}

/** True when decoding the bytes fails with `FCT_E161`. */
function rejected(buf: Buffer, at = 0, start = 0, end = buf.length): boolean {
  try {
    new Decoder(buf, start, end).decode(at)
    return false
  } catch (error) {
    return isFactoriaError(error) && error.code === 'FCT_E161'
  }
}

/** A short UTF-8 string value: control byte 0x40 | length, then the bytes. Keys and values here are under 29 bytes. */
function str(s: string): number[] {
  const bytes = Buffer.from(s)
  if (bytes.length > 28) throw new Error('test string too long for a one-byte size')
  return [0x40 | bytes.length, ...bytes]
}

/** A metadata map (8 pairs) written byte by byte from the spec's key list. */
function metadata(recordSize: number, nodeCount: number): Buffer {
  return Buffer.from([
    0xe8, // map, 8 pairs
    ...str('node_count'), 0xc1, nodeCount, // uint32, 1 byte
    ...str('record_size'), 0xa1, recordSize, // uint16, 1 byte
    ...str('ip_version'), 0xa1, 0x04, // uint16, 1 byte
    ...str('database_type'), ...str('T'),
    ...str('binary_format_major_version'), 0xa1, 0x02,
    ...str('binary_format_minor_version'), 0xa0, // uint16, 0 bytes = 0
    ...str('build_epoch'), 0x01, 0x02, 0x01, // extended uint64 (type 9), 1 byte = 1
    ...str('description'), 0xe0, // empty map
  ])
}

/** A whole database: tree, 16-byte separator, data section, marker, metadata. */
function database(recordSize: number, tree: Buffer, nodeCount: number, data: number[]): Buffer {
  return Buffer.concat([tree, Buffer.alloc(16), Buffer.from(data), MARKER, metadata(recordSize, nodeCount)])
}

/** The map `{ x: 'y' }` as a data section value: map of 1 pair, key "x", value "y". */
const MAP_XY = [0xe1, 0x41, 0x78, 0x41, 0x79]

describe('spec: control byte and extended types', () => {
  it('reads a UTF-8 string of size 2 (control 0x42)', () => {
    assert.equal(decodeBytes(0x42, 0x68, 0x69).value, 'hi')
  })

  it('reads an unsigned 16-bit int of 0 bytes as 0 (control 0xa0)', () => {
    assert.equal(decodeBytes(0xa0).value, 0)
  })

  it('reads an unsigned 32-bit int of 1 byte (control 0xc1)', () => {
    assert.equal(decodeBytes(0xc1, 0x2a).value, 42)
  })

  it('reads a bytes value of 1 byte (control 0x81)', () => {
    assert.deepEqual(decodeBytes(0x81, 0xff).value, new Uint8Array([0xff]))
  })

  it('reads a double of 8 bytes, big-endian (control 0x68)', () => {
    const bytes = Buffer.alloc(8)
    bytes.writeDoubleBE(1.5)
    assert.equal(decodeBytes(0x68, ...bytes).value, 1.5)
  })

  it('reads a map of one pair (control 0xe1)', () => {
    const record = decodeBytes(...MAP_XY).value as MmdbRecord
    assert.equal(record['x'], 'y')
    assert.equal(Object.getPrototypeOf(record), null)
  })

  it('reads an array through the extended type (0x02 0x04 = array of 2)', () => {
    assert.deepEqual(decodeBytes(0x02, 0x04, 0xa1, 0x01, 0xa1, 0x02).value, [1, 2])
  })

  it('reads a signed int32 of 4 bytes with the sign bit set (0x04 0x01, two\'s complement)', () => {
    assert.equal(decodeBytes(0x04, 0x01, 0xff, 0xff, 0xff, 0xfb).value, -5)
  })

  it('reads a signed int32 shorter than 4 bytes as positive (0x02 0x01 → 65531)', () => {
    assert.equal(decodeBytes(0x02, 0x01, 0xff, 0xfb).value, 65531)
  })

  it('reads an unsigned 64-bit int (0x08 0x02, 8 bytes)', () => {
    assert.equal(decodeBytes(0x08, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x2a).value, 42)
  })

  it('reads an unsigned 128-bit int of 3 bytes (0x03 0x03 → 65536)', () => {
    assert.equal(decodeBytes(0x03, 0x03, 0x01, 0x00, 0x00).value, 65536)
  })

  it('reads a boolean from the size bits (0x01 0x07 true, 0x00 0x07 false)', () => {
    assert.equal(decodeBytes(0x01, 0x07).value, true)
    assert.equal(decodeBytes(0x00, 0x07).value, false)
  })

  it('reads a float of 4 bytes, big-endian (0x04 0x08)', () => {
    const bytes = Buffer.alloc(4)
    bytes.writeFloatBE(0.25)
    assert.equal(decodeBytes(0x04, 0x08, ...bytes).value, 0.25)
  })

  it('rejects an extended type byte that would give a type below 8 (0x00 0x00 → type 7)', () => {
    assert.equal(rejected(Buffer.from([0x00, 0x00])), true)
  })
})

describe('spec: payload size encodings', () => {
  it('size 28 sits in the control byte (0x5c)', () => {
    const text = 'a'.repeat(28)
    assert.equal(decodeBytes(0x5c, ...Buffer.from(text)).value, text)
  })

  it('size 29 is 29 plus the next byte (0x5d 0x33 → 80)', () => {
    const text = 'b'.repeat(80)
    assert.equal(decodeBytes(0x5d, 0x33, ...Buffer.from(text)).value, text)
  })

  it('size 30 is 285 plus the next two bytes (0x5e 0x33 0x33 → 13392)', () => {
    const text = 'c'.repeat(13392)
    assert.equal(decodeBytes(0x5e, 0x33, 0x33, ...Buffer.from(text)).value, text)
  })

  it('size 31 is 65821 plus the next three bytes (0x5f 0x33 0x33 0x33 → 3421264)', () => {
    const text = 'd'.repeat(3421264)
    const value = new Decoder(Buffer.from([0x5f, 0x33, 0x33, 0x33, ...Buffer.from(text)]), 0, 4 + text.length).decode(0).value
    assert.equal(value, text)
  })
})

describe('spec: pointers', () => {
  // Control byte 001SSVVV; size SS selects how many bytes follow and what is added to the value.

  it('size 0: value is VVV then one byte (0x20 0x03 → offset 3)', () => {
    const data = Buffer.from([0x20, 0x03, 0x00, 0x42, 0x68, 0x69])
    const decoded = new Decoder(data, 0, data.length).decode(0)
    assert.equal(decoded.value, 'hi')
    assert.equal(decoded.next, 2)
  })

  it('size 1: value is VVV then two bytes plus 2048 (0x28 0x00 0x00 → offset 2048)', () => {
    const data = Buffer.alloc(2048 + 3)
    data.set([0x28, 0x00, 0x00], 0)
    data.set([0x42, 0x68, 0x69], 2048)
    const decoded = new Decoder(data, 0, data.length).decode(0)
    assert.equal(decoded.value, 'hi')
    assert.equal(decoded.next, 3)
  })

  it('size 2: value is VVV then three bytes plus 526336 (0x30 0x00 0x00 0x00 → offset 526336)', () => {
    const data = Buffer.alloc(526336 + 3)
    data.set([0x30, 0x00, 0x00, 0x00], 0)
    data.set([0x42, 0x68, 0x69], 526336)
    const decoded = new Decoder(data, 0, data.length).decode(0)
    assert.equal(decoded.value, 'hi')
    assert.equal(decoded.next, 4)
  })

  it('size 3: four bytes as a 32-bit value, VVV ignored (0x3f + 00 10 00 00 → offset 1048576)', () => {
    const data = Buffer.alloc(1048576 + 3)
    data.set([0x3f], 0)
    data.writeUInt32BE(1048576, 1)
    data.set([0x42, 0x68, 0x69], 1048576)
    const decoded = new Decoder(data, 0, data.length).decode(0)
    assert.equal(decoded.value, 'hi')
    assert.equal(decoded.next, 5)
  })

  it('pointer targets are relative to the data section start, not the buffer start', () => {
    // Buffer: [junk, pointer to data offset 2, 'hi']; the data section starts at byte 1, so offset 2 is byte 3.
    const data = Buffer.from([0xaa, 0x20, 0x02, 0x42, 0x68, 0x69])
    const decoded = new Decoder(data, 1, data.length).decode(1)
    assert.equal(decoded.value, 'hi')
    assert.equal(decoded.next, 3)
  })

  it('rejects a pointer to another pointer (illegal per spec)', () => {
    // 0: pointer to 2; 2: pointer to 4; 4: 'hi'
    assert.equal(rejected(Buffer.from([0x20, 0x02, 0x20, 0x04, 0x42, 0x68, 0x69])), true)
  })

  it('rejects a pointer past the end of the data section', () => {
    assert.equal(rejected(Buffer.from([0x20, 0x05, 0x42, 0x68, 0x69])), true)
  })
})

describe('spec: UTF-8 strings', () => {
  it('keeps a leading byte order mark as part of the string (EF BB BF)', () => {
    assert.equal(decodeBytes(0x43, 0xef, 0xbb, 0xbf).value, '\uFEFF')
  })

  it('rejects invalid UTF-8', () => {
    assert.equal(rejected(Buffer.from([0x41, 0xff])), true)
  })
})

describe('spec: search tree record sizes and lookup', () => {
  it('24-bit: node 0 left → node 1, node 1 left → data offset 0 (node count 2 + 16)', () => {
    const tree = Buffer.alloc(12)
    tree.writeUIntBE(1, 0, 3)
    tree.writeUIntBE(2, 3, 3)
    tree.writeUIntBE(2 + 16, 6, 3)
    tree.writeUIntBE(2, 9, 3)
    const db = readGeoIp(database(24, tree, 2, MAP_XY))
    assert.equal(db.lookup('0.0.0.0')?.['x'], 'y')
    assert.equal(db.lookup('64.0.0.0'), undefined) // node 1 right = node count → empty
    assert.equal(db.lookup('128.0.0.0'), undefined) // node 0 right = node count → empty
  })

  it('28-bit: left is the low 24 bits plus the middle byte high nibble; right uses the low nibble', () => {
    // Node 0 (7 bytes): left = 18 (data offset 0), right = 2 (empty). Both high nibbles are 0.
    // Node 1 is never reached but is set to empty.
    const tree = Buffer.from([
      0x00, 0x00, 0x12, // left low 24 bits = 18
      0x00, // middle byte: left bits 27..24 in the high nibble, right bits 27..24 in the low nibble
      0x00, 0x00, 0x02, // right low 24 bits = 2
      0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
    ])
    const db = readGeoIp(database(28, tree, 2, MAP_XY))
    assert.equal(db.metadata.recordSize, 28)
    assert.equal(db.lookup('0.0.0.0')?.['x'], 'y')
    assert.equal(db.lookup('128.0.0.0'), undefined)
  })

  it('32-bit: each record is 4 bytes, big-endian', () => {
    const tree = Buffer.from([
      0x00, 0x00, 0x00, 0x01, // left → node 1
      0x00, 0x00, 0x00, 0x02, // right → empty
      0x00, 0x00, 0x00, 0x12, // node 1 left → data offset 0 (2 + 16)
      0x00, 0x00, 0x00, 0x02,
    ])
    const db = readGeoIp(database(32, tree, 2, MAP_XY))
    assert.equal(db.metadata.recordSize, 32)
    assert.equal(db.lookup('0.0.0.0')?.['x'], 'y')
    assert.equal(db.lookup('64.0.0.0'), undefined)
  })

  it('rejects a record between the node count and the data section (node count + 1 .. + 15)', () => {
    // Node count 2 and a 2-node tree: the record 2 + 5 falls in the forbidden range 3..17 of the spec.
    const tree = Buffer.alloc(12)
    tree.writeUIntBE(2 + 5, 0, 3)
    tree.writeUIntBE(2, 3, 3)
    tree.writeUIntBE(2, 6, 3)
    tree.writeUIntBE(2, 9, 3)
    const db = readGeoIp(database(24, tree, 2, MAP_XY))
    assert.throws(() => db.lookup('0.0.0.0'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E161')
  })
})
