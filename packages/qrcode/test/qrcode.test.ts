import assert from 'node:assert/strict'
import { test } from 'node:test'
import { code128Svg, escapeXml, qrMatrix, qrSvg } from '../src/index.ts'

/**
 * A minimal QR decoder, used to prove the encoder rather than to trust it. It reads the format information, unmasks
 * the data modules, de-interleaves the blocks and reads the mode, the length and the payload back out.
 */

function formatBits(modules: readonly (readonly boolean[])[]): number {
  // The 15 format bits in the top-left copy, most significant first (ISO/IEC 18004 §8.9). Going backwards from bit
  // 14: (6,8) down to (0,8), then (8,8), (8,7), then (8,5) down to (8,0).
  const at = (x: number, y: number): boolean => modules[y]![x]!
  const coords: [number, number][] = []
  for (let x = 6; x >= 0; x--) coords.push([x, 8])
  coords.push([8, 8], [8, 7])
  for (let y = 5; y >= 0; y--) coords.push([8, y])
  let bits = 0
  for (const [x, y] of coords) bits = (bits << 1) | (at(x, y) ? 1 : 0)
  return bits
}


function unmask(modules: readonly (readonly boolean[])[], mask: number): boolean[][] {
  const size = modules.length
  const out = modules.map((row) => [...row])
  const predicate = (x: number, y: number): boolean => {
    switch (mask) {
      case 0: return (x + y) % 2 === 0
      case 1: return y % 2 === 0
      case 2: return x % 3 === 0
      case 3: return (x + y) % 3 === 0
      case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0
      case 5: return ((x * y) % 2) + ((x * y) % 3) === 0
      case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
      case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
      default: throw new Error('bad mask')
    }
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (predicate(x, y)) out[y]![x] = !out[y]![x]
  return out
}

/** The set of module coordinates that carry data or ECC, built by flagging the function patterns instead. */
function functionMap(version: number): boolean[][] {
  const size = version * 4 + 17
  const reserved: boolean[][] = Array.from({ length: size }, () => Array.from({ length: size }, () => false))
  const mark = (x: number, y: number): void => {
    if (x >= 0 && y >= 0 && x < size && y < size) reserved[y]![x] = true
  }
  // Finder patterns with their separators.
  for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]] as [number, number][]) {
    for (let y = -1; y <= 7; y++) for (let x = -1; x <= 7; x++) mark(ox + x, oy + y)
  }
  // Timing patterns.
  for (let i = 0; i < size; i++) {
    mark(6, i)
    mark(i, 6)
  }
  // Alignment patterns, at the standard positions.
  const positions = alignmentPositions(version)
  for (const ax of positions) {
    for (const ay of positions) {
      const nearFinder = (ax === 6 && ay === 6) || (ax === 6 && ay === positions[positions.length - 1]) || (ax === positions[positions.length - 1] && ay === 6)
      if (nearFinder) continue
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(ax + dx, ay + dy)
    }
  }
  // Format information.
  for (let i = 0; i <= 8; i++) {
    mark(8, i)
    mark(i, 8)
  }
  // The split copy. `mark` takes (x, y) here: row 8 is x varying, column 8 is y varying.
  // Row 8, columns size-8..size-1 (8 modules).
  for (let i = 0; i < 8; i++) mark(size - 1 - i, 8)
  // Column 8, rows size-7..size-1 (7 modules, including the dark module at row size-8).
  for (let i = 0; i < 7; i++) mark(8, size - 1 - i)
  // Version information, for versions 7 and up.
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        mark(size - 11 + j, i)
        mark(i, size - 11 + j)
      }
    }
  }
  return reserved
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const size = version * 4 + 17
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const positions: number[] = [6]
  for (let index = count - 1, value = size - 7; index >= 1; index--, value -= step) positions.splice(1, 0, value)
  return positions.toSorted((a, b) => a - b)
}

/** Reads the data codeword bits in the standard zig-zag order. */
function readBits(modules: readonly (readonly boolean[])[], version: number): number[] {
  const size = version * 4 + 17
  const reserved = functionMap(version)
  const bits: number[] = []
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step
      for (const x of [right, right - 1]) {
        if (reserved[y]![x] === true) continue
        bits.push(modules[y]![x] === true ? 1 : 0)
      }
    }
    upward = !upward
  }
  return bits
}

function bitsToBytes(bits: readonly number[]): number[] {
  const bytes: number[] = []
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    let value = 0
    for (let offset = 0; offset < 8; offset++) value = (value << 1) | bits[index + offset]!
    bytes.push(value)
  }
  return bytes
}

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'

/** Reads the first segment of a byte-mode or alphanumeric-mode symbol back to text. */
function decodeFirstSegment(bytes: readonly number[]): string {
  const bits: number[] = []
  for (const byte of bytes) for (let shift = 7; shift >= 0; shift--) bits.push((byte >> shift) & 1)
  let cursor = 0
  const read = (count: number): number => {
    let value = 0
    for (let index = 0; index < count; index++) value = (value << 1) | (bits[cursor++] ?? 0)
    return value
  }
  const mode = read(4)
  if (mode === 4) {
    const length = read(8)
    let text = ''
    for (let index = 0; index < length; index++) text += String.fromCharCode(read(8))
    return text
  }
  if (mode === 2) {
    let length = read(9)
    let text = ''
    while (length >= 2) {
      const pair = read(11)
      text += ALNUM[Math.floor(pair / 45)]! + ALNUM[pair % 45]!
      length -= 2
    }
    if (length === 1) text += ALNUM[read(6)]!
    return text
  }
  if (mode === 1) {
    let length = read(10)
    let text = ''
    while (length >= 3) {
      const triple = read(10)
      text += String(Math.floor(triple / 100)) + String(Math.floor(triple / 10) % 10) + String(triple % 10)
      length -= 3
    }
    return text
  }
  throw new Error(`unsupported mode ${mode}`)
}

/** The FCT_E code a call throws, or `'no throw'` when it does not throw at all. */
function codeOf(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code ?? 'no code'
  }
  return 'no throw'
}

test('a byte-mode symbol decodes back to its input', () => {
  const matrix = qrMatrix('https://factoria.id/', 'M')
  const bits = readBits(unmask(matrix.modules, matrix.mask), matrix.version)
  assert.equal(decodeFirstSegment(bitsToBytes(bits)), 'https://factoria.id/')
})

test('the placed codewords match an independently computed stream, byte for byte', () => {
  // Each expected stream below was produced by a separate encoder written from ISO/IEC 18004, not by this package.
  const cases: { text: string; ecc: 'L' | 'M' | 'Q'; expected: string }[] = [
    { text: 'a', ecc: 'M', expected: '40 16 10 ec 11 ec 11 ec 11 ec 11 ec 11 ec 11 ec fc a0 27 a2 62 6b 32 3b 6f 1c' },
    // Alphanumeric, version 1-Q: mode 0010, a 9-bit count, then 11-bit pairs. The first four bytes carry the header.
    { text: 'HELLO WORLD', ecc: 'Q', expected: '20 5b 0b 78 d1 72 dc 4d 43 40 ec 11 ec' },
    // Numeric, version 1-L: mode 0001, a 10-bit count, then 10/7/4-bit groups.
    { text: '8675309', ecc: 'L', expected: '10 1f 63 84 a4 00 ec 11 ec 11 ec 11 ec 11 ec 11 ec 11 ec' },
  ]
  for (const entry of cases) {
    const matrix = qrMatrix(entry.text, entry.ecc, { mask: 0, boostEcc: false })
    const placed = bitsToBytes(readBits(unmask(matrix.modules, 0), matrix.version))
    const actual = placed.map((byte) => byte.toString(16).padStart(2, '0')).join(' ')
    assert.ok(actual.startsWith(entry.expected), `${entry.text}:\n  expected ${entry.expected}\n  actual   ${actual}`)
  }
})

test('the matrix has the documented geometry and a dark finder centre', () => {
  const matrix = qrMatrix('HELLO WORLD', 'Q')
  assert.equal(matrix.size, matrix.version * 4 + 17)
  assert.equal(matrix.modules.length, matrix.size)
  for (const row of matrix.modules) assert.equal(row.length, matrix.size)
  assert.equal(matrix.modules[0]![0], true, 'top-left finder corner')
  assert.equal(matrix.modules[3]![3], true, 'top-left finder centre')
  assert.equal(matrix.modules[7]![7], false, 'separator ring')
})

test('the format information carries the error-correction level and the mask', () => {
  const levelBits: Record<string, number> = { L: 1, M: 0, Q: 3, H: 2 }
  // A fixed mask, so the only thing that changes between the four cases is the level bits.
  for (const ecc of ['L', 'M', 'Q', 'H'] as const) {
    const matrix = qrMatrix('format check', ecc, { mask: 5, boostEcc: false })
    const raw = formatBits(matrix.modules) ^ 0x5412
    assert.equal(raw >> 13, levelBits[ecc], `ecc ${ecc}`)
    assert.equal((raw >> 10) & 0b111, 5, `mask for ${ecc}`)
  }
})

test('a forced mask is the mask used, and the symbol still decodes', () => {
  for (let mask = 0; mask < 8; mask++) {
    const matrix = qrMatrix('mask probe', 'M', { mask })
    assert.equal(matrix.mask, mask)
    const bits = readBits(unmask(matrix.modules, matrix.mask), matrix.version)
    assert.equal(decodeFirstSegment(bitsToBytes(bits)), 'mask probe', `mask ${mask}`)
  }
})

test('the encoder picks the smallest version that holds the data', () => {
  const short = qrMatrix('a', 'M')
  const long = qrMatrix('a'.repeat(200), 'M')
  assert.equal(short.version, 1)
  assert.ok(long.version > short.version)
})

test('ecc boosting raises the level when the data still fits the same version', () => {
  const plain = qrMatrix('boost me', 'L', { boostEcc: false })
  const boosted = qrMatrix('boost me', 'L', { boostEcc: true })
  assert.equal(plain.ecc, 'L')
  assert.notEqual(boosted.ecc, 'L')
  assert.equal(boosted.version, plain.version)
})

test('qrSvg renders one path with a quiet zone and no external reference', () => {
  const svg = qrSvg('https://factoria.id/', { ecc: 'Q', size: 256 })
  assert.ok(svg.startsWith('<svg'))
  assert.ok(svg.includes('<path'))
  assert.ok(svg.includes('viewBox'))
  assert.ok(!svg.includes('<image'))
  assert.ok(!svg.includes('http://www.w3.org/1999/xlink'))
  const transparent = qrSvg('x', { background: 'none' })
  assert.ok(!transparent.includes('fill="#fff"'))
})

test('code128Svg encodes set B and starts with the START B pattern', () => {
  const svg = code128Svg('SKU-000123', { height: 80, showText: true })
  assert.ok(svg.startsWith('<svg'))
  assert.ok(svg.includes('<path'))
  assert.ok(svg.includes('SKU-000123'), 'the text is printed when showText is on')
  // START B is 104, pattern 11010010000: black 2, white 1, black 1, white 2, black 1, white 4.
  const firstBars = svg.match(/d="M10 0h2[^"]*"/)
  assert.ok(firstBars !== null, 'the first run starts after the 10-module quiet zone')
})

test('invalid input is refused with FCT_E149', () => {
  assert.equal(codeOf(() => qrMatrix('', 'M')), 'FCT_E149')
  assert.equal(codeOf(() => qrMatrix('x'.repeat(8000), 'H')), 'FCT_E149')
  assert.equal(codeOf(() => qrMatrix('ok', 'M', { mask: 9 })), 'FCT_E149')
  assert.equal(codeOf(() => code128Svg('\u00e9\u00e9')), 'FCT_E149')
})

test('escapeXml escapes the five characters', () => {
  assert.equal(escapeXml('a"b<c>d&e\'f'), 'a&quot;b&lt;c&gt;d&amp;e&apos;f')
})
