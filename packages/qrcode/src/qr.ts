import { ECC_CODEWORDS_PER_BLOCK, NUM_ERROR_CORRECTION_BLOCKS } from './qr-tables.ts'
import { FactoriaError } from '@factoria-js/core'

/** QR error-correction level: L (about 7%), M (15%), Q (25%) or H (30%) of codewords recoverable. */
export type QrEcc = 'L' | 'M' | 'Q' | 'H'

/** The QR character modes. Byte mode carries UTF-8. */
export type QrMode = 'numeric' | 'alphanumeric' | 'byte'

/** A QR symbol as a square grid: `modules[y][x]` is `true` for a dark module. */
export interface QrMatrix {
  /** Version 1 to 40. */
  readonly version: number
  /** Width and height in modules, `version * 4 + 17`. */
  readonly size: number
  /** Mask pattern number, 0 to 7. */
  readonly mask: number
  /** Error-correction level used. */
  readonly ecc: QrEcc
  /** The grid, row by row. */
  readonly modules: readonly (readonly boolean[])[]
}

const ECC_INDEX: Readonly<Record<QrEcc, number>> = { L: 0, M: 1, Q: 2, H: 3 }
const ECC_FORMAT_BITS: Readonly<Record<QrEcc, number>> = { L: 1, M: 0, Q: 3, H: 2 }
const ALPHANUMERIC_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
const NUMERIC_RE = /^[0-9]*$/
const ALPHANUMERIC_RE = /^[A-Z0-9 $%*+./:-]*$/
const MIN_VERSION = 1
const MAX_VERSION = 40
const PENALTY_N1 = 3
const PENALTY_N2 = 3
const PENALTY_N3 = 40
const PENALTY_N4 = 10

interface Segment {
  readonly mode: QrMode
  readonly numChars: number
  readonly bits: readonly number[]
}

const modeBits: Readonly<Record<QrMode, number>> = { numeric: 0x1, alphanumeric: 0x2, byte: 0x4 }

function charCountBits(mode: QrMode, version: number): number {
  const band = version <= 9 ? 0 : version <= 26 ? 1 : 2
  const table: Readonly<Record<QrMode, readonly number[]>> = {
    numeric: [10, 12, 14],
    alphanumeric: [9, 11, 13],
    byte: [8, 16, 16],
  }
  return table[mode][band]!
}

function appendBits(value: number, length: number, out: number[]): void {
  for (let i = length - 1; i >= 0; i--) out.push((value >>> i) & 1)
}

function utf8Bytes(text: string): number[] {
  return [...new TextEncoder().encode(text)]
}

function makeSegment(mode: QrMode, text: string): Segment {
  const bits: number[] = []
  if (mode === 'numeric') {
    for (let i = 0; i < text.length; ) {
      const n = Math.min(text.length - i, 3)
      appendBits(Number.parseInt(text.slice(i, i + n), 10), n * 3 + 1, bits)
      i += n
    }
    return { mode, numChars: text.length, bits }
  }
  if (mode === 'alphanumeric') {
    let i = 0
    for (; i + 2 <= text.length; i += 2) {
      appendBits(ALPHANUMERIC_CHARSET.indexOf(text[i]!) * 45 + ALPHANUMERIC_CHARSET.indexOf(text[i + 1]!), 11, bits)
    }
    if (i < text.length) appendBits(ALPHANUMERIC_CHARSET.indexOf(text[i]!), 6, bits)
    return { mode, numChars: text.length, bits }
  }
  const bytes = utf8Bytes(text)
  for (const b of bytes) appendBits(b, 8, bits)
  return { mode, numChars: bytes.length, bits }
}

/** Chooses one segment for the whole text, the most compact mode that can hold every character. */
function segmentFor(text: string): Segment[] {
  if (text === '') return []
  if (NUMERIC_RE.test(text)) return [makeSegment('numeric', text)]
  if (ALPHANUMERIC_RE.test(text)) return [makeSegment('alphanumeric', text)]
  return [makeSegment('byte', text)]
}

function segmentBits(segments: readonly Segment[], version: number): number {
  let total = 0
  for (const seg of segments) {
    const ccBits = charCountBits(seg.mode, version)
    if (seg.numChars >= 1 << ccBits) return Number.POSITIVE_INFINITY
    total += 4 + ccBits + seg.bits.length
  }
  return total
}

function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2
    result -= (25 * numAlign - 10) * numAlign - 55
    if (version >= 7) result -= 36
  }
  return result
}

function dataCodewords(version: number, ecc: QrEcc): number {
  const i = ECC_INDEX[ecc]
  return Math.floor(rawDataModules(version) / 8) - ECC_CODEWORDS_PER_BLOCK[i]![version]! * NUM_ERROR_CORRECTION_BLOCKS[i]![version]!
}

function gfMultiply(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

function rsDivisor(degree: number): number[] {
  const result: number[] = Array.from({ length: degree - 1 }, () => 0)
  result.push(1)
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j]!, root)
      if (j + 1 < result.length) result[j] = result[j]! ^ result[j + 1]!
    }
    root = gfMultiply(root, 0x02)
  }
  return result
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result: number[] = divisor.map(() => 0)
  for (const b of data) {
    const factor = b ^ result.shift()!
    result.push(0)
    divisor.forEach((coef, i) => {
      result[i] = result[i]! ^ gfMultiply(coef, factor)
    })
  }
  return result
}

function alignmentPositions(version: number, size: number): number[] {
  if (version === 1) return []
  const numAlign = Math.floor(version / 7) + 2
  const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2
  const result = [6]
  for (let pos = size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos)
  return result
}

function addEccAndInterleave(data: readonly number[], version: number, ecc: QrEcc): number[] {
  const i = ECC_INDEX[ecc]
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[i]![version]!
  const blockEccLen = ECC_CODEWORDS_PER_BLOCK[i]![version]!
  const rawCodewords = Math.floor(rawDataModules(version) / 8)
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks)
  const shortBlockLen = Math.floor(rawCodewords / numBlocks)
  const divisor = rsDivisor(blockEccLen)
  const blocks: number[][] = []
  for (let b = 0, k = 0; b < numBlocks; b++) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (b < numShortBlocks ? 0 : 1))
    k += dat.length
    const ecCodes = rsRemainder(dat, divisor)
    if (b < numShortBlocks) dat.push(0)
    blocks.push([...dat, ...ecCodes])
  }
  const result: number[] = []
  for (let i2 = 0; i2 < blocks[0]!.length; i2++) {
    blocks.forEach((block, j) => {
      if (i2 !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(block[i2]!)
    })
  }
  return result
}

/** Counts the 1:1:3:1:1 finder-like patterns in a run history, as Nayuki's finderPenaltyCountPatterns does. */
function countPatterns(h: readonly number[]): number {
  const n = h[1]!
  const core = n > 0 && h[2] === n && h[3] === n * 3 && h[4] === n && h[5] === n
  return (core && h[0]! >= n * 4 && h[6]! >= n ? 1 : 0) + (core && h[6]! >= n * 4 && h[0]! >= n ? 1 : 0)
}

/** Builds the symbol grid for one version, ECC level and mask, as Nayuki's low-level constructor does. */
class Grid {
  readonly version: number
  readonly ecc: QrEcc
  readonly size: number
  readonly modules: boolean[][]
  readonly isFunction: boolean[][]

  constructor(version: number, ecc: QrEcc) {
    this.version = version
    this.ecc = ecc
    this.size = version * 4 + 17
    this.modules = Array.from({ length: this.size }, () => Array.from({ length: this.size }, () => false))
    this.isFunction = Array.from({ length: this.size }, () => Array.from({ length: this.size }, () => false))
  }

  set(x: number, y: number, dark: boolean): void {
    this.modules[y]![x] = dark
    this.isFunction[y]![x] = true
  }

  drawFunctionPatterns(): void {
    for (let i = 0; i < this.size; i++) {
      this.set(6, i, i % 2 === 0)
      this.set(i, 6, i % 2 === 0)
    }
    this.drawFinder(3, 3)
    this.drawFinder(this.size - 4, 3)
    this.drawFinder(3, this.size - 4)
    const positions = alignmentPositions(this.version, this.size)
    positions.forEach((x, i) => {
      positions.forEach((y, j) => {
        if (!((i === 0 && j === 0) || (i === 0 && j === positions.length - 1) || (i === positions.length - 1 && j === 0))) {
          this.drawAlignment(x, y)
        }
      })
    })
    this.drawFormatBits(0)
    this.drawVersion()
  }

  drawFinder(x: number, y: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        const xx = x + dx
        const yy = y + dy
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) this.set(xx, yy, dist !== 2 && dist !== 4)
      }
    }
  }

  drawAlignment(x: number, y: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) this.set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }
  }

  drawFormatBits(mask: number): void {
    const data = (ECC_FORMAT_BITS[this.ecc] << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (i: number): boolean => ((bits >>> i) & 1) !== 0
    for (let i = 0; i <= 5; i++) this.set(8, i, bit(i))
    this.set(8, 7, bit(6))
    this.set(8, 8, bit(7))
    this.set(7, 8, bit(8))
    for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) this.set(this.size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) this.set(8, this.size - 15 + i, bit(i))
    this.set(8, this.size - 8, true)
  }

  drawVersion(): void {
    if (this.version < 7) return
    let rem = this.version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (this.version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0
      const a = this.size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      this.set(a, b, dark)
      this.set(b, a, dark)
    }
  }

  drawCodewords(data: readonly number[]): void {
    let i = 0
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (let vert = 0; vert < this.size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j
          const upward = ((right + 1) & 2) === 0
          const y = upward ? this.size - 1 - vert : vert
          if (!this.isFunction[y]![x] && i < data.length * 8) {
            this.modules[y]![x] = ((data[i >>> 3]! >>> (7 - (i & 7))) & 1) !== 0
            i++
          }
        }
      }
    }
  }

  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        let invert: boolean
        switch (mask) {
          case 0:
            invert = (x + y) % 2 === 0
            break
          case 1:
            invert = y % 2 === 0
            break
          case 2:
            invert = x % 3 === 0
            break
          case 3:
            invert = (x + y) % 3 === 0
            break
          case 4:
            invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
            break
          case 5:
            invert = ((x * y) % 2) + ((x * y) % 3) === 0
            break
          case 6:
            invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
            break
          default:
            invert = ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0
        }
        if (!this.isFunction[y]![x] && invert) this.modules[y]![x] = !this.modules[y]![x]
      }
    }
  }

  penalty(): number {
    let result = 0
    const addHistory = (runLength: number, h: number[]): void => {
      let len = runLength
      if (h[0] === 0) len += this.size
      h.pop()
      h.unshift(len)
    }
    const terminate = (color: boolean, runLength: number, h: number[]): number => {
      let len = runLength
      if (color) {
        addHistory(len, h)
        len = 0
      }
      len += this.size
      addHistory(len, h)
      return countPatterns(h)
    }
    const scan = (get: (i: number) => boolean): number => {
      let runColor = false
      let runLen = 0
      const h = [0, 0, 0, 0, 0, 0, 0]
      let score = 0
      for (let i = 0; i < this.size; i++) {
        if (get(i) === runColor) {
          runLen++
          if (runLen === 5) score += PENALTY_N1
          else if (runLen > 5) score++
        } else {
          addHistory(runLen, h)
          if (!runColor) score += countPatterns(h) * PENALTY_N3
          runColor = get(i)
          runLen = 1
        }
      }
      score += terminate(runColor, runLen, h) * PENALTY_N3
      return score
    }
    for (let y = 0; y < this.size; y++) result += scan((x) => this.modules[y]![x]!)
    for (let x = 0; x < this.size; x++) result += scan((y) => this.modules[y]![x]!)
    for (let y = 0; y < this.size - 1; y++) {
      for (let x = 0; x < this.size - 1; x++) {
        const c = this.modules[y]![x]
        if (c === this.modules[y]![x + 1] && c === this.modules[y + 1]![x] && c === this.modules[y + 1]![x + 1]) result += PENALTY_N2
      }
    }
    let dark = 0
    for (const row of this.modules) for (const c of row) if (c) dark++
    const total = this.size * this.size
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
    result += k * PENALTY_N4
    return result
  }
}

/** Encodes the segments at the given version, ECC level and mask (or the best mask when `mask` is -1). */
function buildMatrix(version: number, ecc: QrEcc, data: readonly number[], mask: number): QrMatrix {
  const grid = new Grid(version, ecc)
  grid.drawFunctionPatterns()
  grid.drawCodewords(addEccAndInterleave(data, version, ecc))
  let chosen = mask
  if (chosen === -1) {
    let best = Number.POSITIVE_INFINITY
    for (let m = 0; m < 8; m++) {
      grid.applyMask(m)
      grid.drawFormatBits(m)
      const score = grid.penalty()
      if (score < best) {
        best = score
        chosen = m
      }
      grid.applyMask(m)
    }
  }
  grid.applyMask(chosen)
  grid.drawFormatBits(chosen)
  return { version, size: grid.size, mask: chosen, ecc, modules: grid.modules }
}

/** Options for {@link qrMatrix}. */
export interface QrMatrixOptions {
  /** Force mask pattern 0 to 7. Omit it to choose the lowest-penalty mask. */
  readonly mask?: number
  /** Raise the ECC level while the data still fits the same version. Default `true`. */
  readonly boostEcc?: boolean
}

/**
 * Encodes `text` as the smallest version that holds it, in the most compact mode, following Nayuki's
 * encodeSegments: the ECC level is raised while the data still fits, then the mask is applied.
 * Throws `FCT_E164` when the text does not fit version 40.
 */
export function qrMatrix(text: string, ecc: QrEcc, options: QrMatrixOptions = {}): QrMatrix {
  const segs = segmentFor(text)
  let version = MIN_VERSION
  let usedBits = segmentBits(segs, version)
  while (usedBits > dataCodewords(version, ecc) * 8) {
    if (version >= MAX_VERSION) throw new FactoriaError('FCT_E164', 'The text is too long for a QR code at this error correction level.')
    version++
    usedBits = segmentBits(segs, version)
  }
  let level = ecc
  if (options.boostEcc !== false) {
    for (const candidate of ['M', 'Q', 'H'] as const) {
      if (ECC_INDEX[candidate] > ECC_INDEX[level] && usedBits <= dataCodewords(version, candidate) * 8) level = candidate
    }
  }
  const bits: number[] = []
  for (const seg of segs) {
    appendBits(modeBits[seg.mode], 4, bits)
    appendBits(seg.numChars, charCountBits(seg.mode, version), bits)
    bits.push(...seg.bits)
  }
  const capacity = dataCodewords(version, level) * 8
  appendBits(0, Math.min(4, capacity - bits.length), bits)
  appendBits(0, (8 - (bits.length % 8)) % 8, bits)
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) appendBits(pad, 8, bits)
  const codewords: number[] = []
  while (codewords.length * 8 < bits.length) codewords.push(0)
  bits.forEach((b, i) => {
    codewords[i >>> 3]! |= b << (7 - (i & 7))
  })
  return buildMatrix(version, level, codewords, options.mask ?? -1)
}
