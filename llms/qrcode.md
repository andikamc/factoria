# @factoria-js/qrcode

- **Version**: `1.1.0`
- **Directory**: `packages/qrcode`
- **Description**: Factoria QR code and Code 128 barcodes as SVG, without dependencies

## README

# @factoria-js/qrcode

QR Code (ISO/IEC 18004, Model 2) and Code 128 barcodes as SVG. Numeric, alphanumeric and byte modes, versions 1 to
40, Reed–Solomon error correction, all eight masks with penalty scoring, and the format and version information.
No dependency and no `eval`.

```ts
import { qrSvg, code128Svg } from '@factoria-js/qrcode'

const qr = qrSvg('https://factoria.id/', { ecc: 'Q', size: 256 })
const bars = code128Svg('SKU-000123', { height: 80, showText: true })
void qr
void bars
```

```ts
import { qrMatrix } from '@factoria-js/qrcode'

const matrix = qrMatrix('HELLO WORLD', 'Q')
const squares = matrix.size * matrix.size
void squares
```

`ecc` is `L`, `M`, `Q` or `H` (default `M`). The encoder raises the level while the data still fits the same version.
`mask` forces a pattern from 0 to 7; by default the lowest-penalty one is chosen. `margin` is the quiet zone in
modules (default 4), `size` the output width in pixels, and `color`/`background` any CSS colour or `'none'`.

Input that does not fit, is empty, or names a mask outside 0–7 throws `FCT_E149`.

## Credit

The error-correction tables follow Project Nayuki's generator (MIT), and the Code 128 bar patterns come from ZXing
(Apache-2.0). Both notices are kept in the source.

## Public entry point

`packages/qrcode/src/index.ts`

```ts
import { FactoriaError } from '@factoria-js/core'

/** Error-correction level: recovers roughly 7, 15, 25 or 30 percent of a damaged symbol as L, M, Q or H. */
export type QrEcc = 'L' | 'M' | 'Q' | 'H'

/** The character class a text uses: digits, the 45-character alphanumeric set, or bytes as UTF-8. */
export type QrMode = 'numeric' | 'alphanumeric' | 'byte'

/** How `qrMatrix()` and `qrSvg()` encode a text. */
export interface QrMatrixOptions {
  /** Force mask pattern 0 to 7. Omit it to choose the lowest-penalty mask. */
  readonly mask?: number
  /** Raise the ECC level while the data still fits the same version. Default `true`. */
  readonly boostEcc?: boolean
}

/** An encoded QR symbol, as modules rather than as markup. */
export interface QrMatrix {
  /** The QR version, 1 to 40. */
  readonly version: number
  /** Width and height in modules, `version * 4 + 17`. */
  readonly size: number
  /** Mask pattern number, 0 to 7. */
  readonly mask: number
  /** Error-correction level used. */
  readonly ecc: QrEcc
  /** The grid, row by row; `modules[y][x]` is `true` for a dark module. */
  readonly modules: readonly (readonly boolean[])[]
}

/** How `qrSvg()` renders a symbol. */
export interface QrSvgOptions extends QrMatrixOptions {
  /** Error-correction level, L, M, Q or H. Default `'M'`. */
  readonly ecc?: QrEcc
  /** Quiet zone width in modules around the symbol. Default `4`, the ISO minimum. */
  readonly margin?: number
  /** Width and height of the SVG in pixels. Default: one pixel per module. */
  readonly size?: number
  /** Dark module colour. Default `'#000'`. */
  readonly color?: string
  /** Background colour. Default `'#fff'`. Pass `'none'` for a transparent background. */
  readonly background?: string
}

/** How `code128Svg()` renders a barcode. */
export interface Code128SvgOptions {
  /** Bar height in pixels. Default `60`. */
  readonly height?: number
  /** Width of the narrowest bar (one module) in pixels. Default `1`. */
  readonly moduleWidth?: number
  /** Print the encoded text below the bars. Default `false`. */
  readonly showText?: boolean
  /** Quiet zone, in modules, on the left and right. Default `10`, the standard minimum. */
  readonly margin?: number
  /** Bar colour. Default `'#000'`. */
  readonly color?: string
  /** Background colour. Default `'#fff'`. */
  readonly background?: string
}

/** ECC level indices match the 2-bit field the format information carries, so the tables are indexed by it directly. */
const ECC_INDEX: Readonly<Record<QrEcc, 0 | 1 | 2 | 3>> = { L: 0, M: 1, Q: 2, H: 3 }
const ECC_BY_INDEX: readonly QrEcc[] = ['L', 'M', 'Q', 'H']
const ECC_FORMAT_BITS: readonly number[] = [1, 0, 3, 2]

/** Mode indicator values, ISO/IEC 18004 Table 2. */
const MODE_BITS: Readonly<Record<QrMode, number>> = { numeric: 1, alphanumeric: 2, byte: 4 }

/** Versions 1 to 40, one row each, columns L, M, Q, H: the number of error-correction blocks. */
const ECC_BLOCKS: readonly (readonly number[])[] = [
  [1, 1, 1, 1],
  [1, 1, 1, 1],
  [1, 1, 2, 2],
  [1, 2, 2, 4],
  [1, 2, 4, 4],
  [2, 4, 4, 4],
  [2, 4, 6, 5],
  [2, 4, 6, 6],
  [2, 5, 8, 8],
  [4, 5, 8, 8],
  [4, 5, 8, 11],
  [4, 8, 10, 11],
  [4, 9, 12, 16],
  [4, 9, 16, 16],
  [6, 10, 12, 18],
  [6, 10, 17, 16],
  [6, 11, 16, 19],
  [6, 13, 18, 21],
  [7, 14, 21, 25],
  [8, 16, 20, 25],
  [8, 17, 23, 25],
  [9, 17, 23, 34],
  [9, 18, 25, 30],
  [10, 20, 27, 32],
  [12, 21, 29, 35],
  [12, 23, 34, 37],
  [12, 25, 34, 40],
  [13, 26, 35, 42],
  [14, 28, 38, 45],
  [15, 29, 40, 48],
  [16, 31, 43, 51],
  [17, 33, 45, 54],
  [18, 35, 48, 57],
  [19, 37, 51, 60],
  [19, 38, 53, 63],
  [20, 40, 56, 66],
  [21, 43, 59, 70],
  [22, 45, 62, 74],
  [24, 47, 65, 77],
  [25, 49, 68, 81],
]

/** Versions 1 to 40, one row each, columns L, M, Q, H: the total number of error-correction codewords. */
const ECC_CODEWORDS: readonly (readonly number[])[] = [
  [7, 10, 13, 17],
  [10, 16, 22, 28],
  [15, 26, 36, 44],
  [20, 36, 52, 64],
  [26, 48, 72, 88],
  [36, 64, 96, 112],
  [40, 72, 108, 130],
  [48, 88, 132, 156],
  [60, 110, 160, 192],
  [72, 130, 192, 224],
  [80, 150, 224, 264],
  [96, 176, 260, 308],
  [104, 198, 288, 352],
  [120, 216, 320, 384],
  [132, 240, 360, 432],
  [144, 280, 408, 480],
  [168, 308, 448, 532],
  [180, 338, 504, 588],
  [196, 364, 546, 650],
  [224, 416, 600, 700],
  [224, 442, 644, 750],
  [252, 476, 690, 816],
  [270, 504, 750, 900],
  [300, 560, 810, 960],
  [312, 588, 870, 1050],
  [336, 644, 952, 1110],
  [360, 700, 1020, 1200],
  [390, 728, 1050, 1260],
  [420, 784, 1140, 1350],
  [450, 812, 1200, 1440],
  [480, 868, 1290, 1530],
  [510, 924, 1350, 1620],
  [540, 980, 1440, 1710],
  [570, 1036, 1530, 1800],
  [570, 1064, 1590, 1890],
  [600, 1120, 1680, 1980],
  [630, 1204, 1770, 2100],
  [660, 1260, 1860, 2220],
  [720, 1316, 1950, 2310],
  [750, 1372, 2040, 2430],
]

/** Total data and error-correction codewords in a symbol, versions 1 to 40 (entry 0 is unused). */
const TOTAL_CODEWORDS: readonly number[] = [
  0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991, 1085, 1156, 1258, 1364, 1474, 1588, 1706,
  1828, 1921, 2051, 2185, 2323, 2465, 2611, 2761, 2876, 3034, 3196, 3362, 3532, 3706,
]

/** Alignment-pattern centre coordinates (rows and columns share the table), versions 2 to 40. */
const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
  [6, 28, 50, 72, 94],
  [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102],
  [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110],
  [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122],
  [6, 30, 54, 78, 102, 126],
  [6, 26, 52, 78, 104, 130],
  [6, 30, 56, 82, 108, 134],
  [6, 34, 60, 86, 112, 138],
  [6, 30, 58, 86, 114, 142],
  [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150],
  [6, 24, 50, 76, 102, 128, 154],
  [6, 28, 54, 80, 106, 132, 158],
  [6, 32, 58, 84, 110, 136, 162],
  [6, 26, 54, 82, 110, 138, 166],
  [6, 30, 58, 86, 114, 142, 170],
]

/** Alphanumeric values: the character's index is its value, ISO/IEC 18004 Table 5. */
const ALPHANUMERIC = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'

/** Throws `FCT_E149` with a message that names the argument and what it allows. */
function reject(message: string): never {
  throw new FactoriaError('FCT_E149', message)
}

/** Greys out a character in the packed QR run so `escapeXml` emits a reference to it; keeps XML metacharacters inside CSS out of the markup. */
function escapeAttribute(text: string): string {
  return escapeXml(text).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`)
}

/** The number of bits the character-count indicator takes for a mode at a version: the version groups are 1-9, 10-26, 27-40. */
function countBits(mode: QrMode, version: number): number {
  const group = version < 10 ? 0 : version < 27 ? 1 : 2
  if (mode === 'numeric') return [10, 12, 14][group]!
  if (mode === 'alphanumeric') return [9, 11, 13][group]!
  return [8, 16, 16][group]!
}

/** One mode for the whole text, which is the compact choice until a long run of digits or capitals is worth a second segment. */
function modeOf(text: string): QrMode {
  if (/^[0-9]+$/.test(text)) return 'numeric'
  if ([...text].every((character) => ALPHANUMERIC.includes(character))) return 'alphanumeric'
  return 'byte'
}

/** The text as its mode's payload bits, without the mode and character-count indicators. */
function payloadBits(text: string, mode: QrMode): number[] {
  const bits: number[] = []
  const push = (value: number, width: number): void => {
    for (let shift = width - 1; shift >= 0; shift--) bits.push((value >>> shift) & 1)
  }
  if (mode === 'numeric') {
    for (let start = 0; start < text.length; start += 3) {
      const run = text.slice(start, start + 3)
      push(Number(run), run.length === 3 ? 10 : run.length === 2 ? 7 : 4)
    }
  } else if (mode === 'alphanumeric') {
    let start = 0
    for (; start + 1 < text.length; start += 2) push(ALPHANUMERIC.indexOf(text[start]!) * 45 + ALPHANUMERIC.indexOf(text[start + 1]!), 11)
    if (start < text.length) push(ALPHANUMERIC.indexOf(text[start]!), 6)
  } else {
    for (const byte of new TextEncoder().encode(text)) push(byte, 8)
  }
  return bits
}

/** Writes the bit stream for `text` at `version` and pads it to `capacity` codewords with the alternating pad bytes of the standard. */
function dataCodewords(text: string, mode: QrMode, version: number, capacity: number): number[] {
  // The count indicator is the number of characters for numeric and alphanumeric mode, and the number of BYTES for
  // byte mode. Using `1` for the first two would declare a one-character segment whatever the text holds.
  const unit = mode === 'byte' ? [...new TextEncoder().encode(text)].length : [...text].length
  const bits = payloadBits(text, mode)
  const stream: number[] = []
  const push = (value: number, width: number): void => {
    for (let shift = width - 1; shift >= 0; shift--) stream.push((value >>> shift) & 1)
  }
  push(MODE_BITS[mode], 4)
  push(unit, countBits(mode, version))
  for (const bit of bits) stream.push(bit)
  const capacityBits = capacity * 8
  // The terminator is up to four zero bits, never more than the capacity leaves free.
  const terminator = Math.min(4, capacityBits - stream.length)
  for (let index = 0; index < terminator; index++) stream.push(0)
  while (stream.length % 8 !== 0) stream.push(0)
  const codewords: number[] = []
  for (let index = 0; index < stream.length; index += 8) {
    let byte = 0
    for (let offset = 0; offset < 8; offset++) byte = (byte << 1) | stream[index + offset]!
    codewords.push(byte)
  }
  for (let pad = 0; codewords.length < capacity; pad++) codewords.push(pad % 2 === 0 ? 0xec : 0x11)
  return codewords
}

/** GF(256) with the QR field polynomial 0x11d; `EXP[LOG[a] + LOG[b]]` is `a * b` for non-zero operands. */
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let value = 1
  for (let index = 0; index < 255; index++) {
    GF_EXP[index] = value
    GF_LOG[value] = index
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let index = 255; index < 512; index++) GF_EXP[index] = GF_EXP[index - 255]!
}

/** Multiplies two field elements. */
function gfMultiply(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

/** The error-correction codewords for one block: the remainder of `data` times `x^degree` divided by the generator polynomial. */
function reedSolomon(data: readonly number[], degree: number): number[] {
  let generator: number[] = [1]
  for (let root = 0; root < degree; root++) {
    const next = Array.from({ length: generator.length + 1 }, () => 0)
    for (let index = 0; index < generator.length; index++) {
      next[index] = (next[index] ?? 0) ^ generator[index]!
      next[index + 1] = (next[index + 1] ?? 0) ^ gfMultiply(generator[index]!, GF_EXP[root]!)
    }
    generator = next
  }
  const remainder = Array.from({ length: degree }, () => 0)
  for (const codeword of data) {
    const factor = codeword ^ remainder[0]!
    remainder.shift()
    remainder.push(0)
    for (let index = 0; index < degree; index++) remainder[index] = (remainder[index] ?? 0) ^ gfMultiply(generator[index + 1]!, factor)
  }
  return remainder
}

/** Splits `data` into the standard's block sizes, appends each block's ECC, and interleaves both as the symbol expects. */
function interleave(data: readonly number[], version: number, ecc: QrEcc): number[] {
  const total = TOTAL_CODEWORDS[version]!
  const blocks = ECC_BLOCKS[version - 1]![ECC_INDEX[ecc]]!
  const eccLength = ECC_CODEWORDS[version - 1]![ECC_INDEX[ecc]]! / blocks
  const shorter = Math.floor(TOTAL_CODEWORDS[version]! / blocks) - eccLength
  const longerCount = total - eccLength * blocks - shorter * blocks
  const groups: number[][] = []
  const corrections: number[][] = []
  let offset = 0
  for (let block = 0; block < blocks; block++) {
    const length = block < longerCount ? shorter + 1 : shorter
    const chunk = data.slice(offset, offset + length)
    offset += length
    groups.push(chunk)
    corrections.push(reedSolomon(chunk, eccLength))
  }
  const result: number[] = []
  const longest = groups[longerCount - 1]?.length ?? shorter
  for (let index = 0; index < longest; index++) for (const group of groups) if (index < group.length) result.push(group[index]!)
  for (let index = 0; index < eccLength; index++) for (const correction of corrections) result.push(correction[index]!)
  return result
}

/** The 15-bit format information: ECC bits, mask, and a BCH(15,5) remainder over 0x537, XORed with 0x5412 so it is never all-zero. */
function formatBits(ecc: QrEcc, mask: number): number {
  const data = (ECC_FORMAT_BITS[ECC_INDEX[ecc]]! << 3) | mask
  let remainder = data << 10
  for (let bit = 14; bit >= 10; bit--) if ((remainder >>> bit) & 1) remainder ^= 0x537 << (bit - 10)
  return ((data << 10) | remainder) ^ 0x5412
}

/** The 18-bit version information, versions 7 and up: the version and a BCH(18,6) remainder over 0x1f25. */
function versionBits(version: number): number {
  let remainder = version << 12
  for (let bit = 17; bit >= 12; bit--) if ((remainder >>> bit) & 1) remainder ^= 0x1f25 << (bit - 12)
  return (version << 12) | remainder
}

/** Mask predicate for patterns 0 to 7, ISO/IEC 18004 Table 10. */
function maskAt(mask: number, row: number, column: number): boolean {
  switch (mask) {
    case 0:
      return (row + column) % 2 === 0
    case 1:
      return row % 2 === 0
    case 2:
      return column % 3 === 0
    case 3:
      return (row + column) % 3 === 0
    case 4:
      return (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0
    case 5:
      return ((row * column) % 2) + ((row * column) % 3) === 0
    case 6:
      return (((row * column) % 2) + ((row * column) % 3)) % 2 === 0
    default:
      return (((row * column) % 3) + ((row + column) % 2)) % 2 === 0
  }
}

/** Rows in a mutable grid used while the symbol is built. */
type Grid = boolean[][]

/** Marks every module a pattern or the format information owns, so data placement and masking leave them alone. */
function reservedGrid(size: number): Grid {
  const reserved: Grid = Array.from({ length: size }, () => Array.from({ length: size }, () => false))
  const mark = (row: number, column: number): void => {
    if (row >= 0 && row < size && column >= 0 && column < size) reserved[row]![column] = true
  }
  // The three finder patterns and their separators. Only three corners carry a finder: the bottom-right corner has
  // none, so the positions are listed rather than taken from a product of the two offsets.
  for (const [row, column] of [[0, 0], [0, size - 7], [size - 7, 0]] as [number, number][]) {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) mark(row + r, column + c)
  }
  // The timing patterns: row 6 and column 6, between the separators.
  for (let index = 8; index < size - 8; index++) {
    mark(6, index)
    mark(index, 6)
  }
  // The two format-information copies. Around the top-left finder: row 8 columns 0..8 and column 8 rows 0..8. The
  // split copy: row 8 columns size-8..size-1, and column 8 rows size-7..size-1 (which includes the dark module).
  for (let index = 0; index <= 8; index++) {
    mark(8, index)
    mark(index, 8)
  }
  for (let index = 0; index < 8; index++) mark(8, size - 1 - index)
  for (let index = 0; index < 7; index++) mark(size - 1 - index, 8)
  return reserved
}

/** Draws the three finder patterns, the timing patterns, the alignment patterns and the dark module. */
function placeFunctionPatterns(modules: Grid, reserved: Grid, version: number): void {
  const size = modules.length
  for (const [startRow, startColumn] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ]) {
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 7; c++) {
        const ring = r === 0 || r === 6 || c === 0 || c === 6
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4
        modules[startRow! + r]![startColumn! + c] = ring || core
      }
    }
  }
  for (let index = 8; index < size - 8; index++) {
    modules[6]![index] = index % 2 === 0
    modules[index]![6] = index % 2 === 0
  }
  if (version >= 2) {
    const positions = ALIGNMENT_POSITIONS[version - 2]!
    for (const row of positions) {
      for (const column of positions) {
        // Centres under a finder pattern belong to the finder, not to an alignment pattern.
        if ((row === 6 && column === 6) || (row === 6 && column === size - 7) || (row === size - 7 && column === 6)) continue
        for (let r = -2; r <= 2; r++) {
          for (let c = -2; c <= 2; c++) {
            modules[row + r]![column + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1
            reserved[row + r]![column + c] = true
          }
        }
      }
    }
  }
  // The dark module is always at (8, 4 * version + 9), one row below the top-right format modules.
  modules[size - 8]![8] = true
}

/** Lays the codewords into the encoding region, two columns at a time upward then downward, skipping the vertical timing column. */
function placeData(modules: Grid, reserved: Grid, codewords: readonly number[]): void {
  const size = modules.length
  let bitIndex = 0
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step
      for (const column of [right, right - 1]) {
        if (reserved[row]![column!]!) continue
        const byte = codewords[bitIndex >> 3]
        modules[row]![column!] = byte === undefined ? false : ((byte >> (7 - (bitIndex & 7))) & 1) === 1
        bitIndex++
      }
    }
    upward = !upward
  }
}

/** Writes the format information twice: around the top-left finder, and split between the other two. */
function writeFormat(modules: Grid, ecc: QrEcc, mask: number): void {
  const size = modules.length
  const bits = formatBits(ecc, mask)
  for (let index = 0; index < 15; index++) {
    const bit = ((bits >> index) & 1) === 1
    // Copy one: rows 0-5 and 7 of column 8, then row 8 from column 8 rightwards.
    if (index < 6) modules[index]![8] = bit
    else if (index < 8) modules[index + 1]![8] = bit
    else modules[8]![index - 8] = bit
    // Copy two: rows 0-7 and 9-14 of column 8, then row 8 from column 7 leftwards.
    if (index < 8) modules[8]![size - 1 - index] = bit
    else if (index < 9) modules[15 - index]![8] = bit
    else modules[14 - index]![8] = bit
  }
}

/** Writes the version information in its two 6x3 blocks, versions 7 and up. */
function writeVersion(modules: Grid, version: number): void {
  const size = modules.length
  const bits = versionBits(version)
  for (let index = 0; index < 18; index++) {
    const bit = ((bits >> index) & 1) === 1
    const row = Math.floor(index / 3)
    const column = size - 11 + (index % 3)
    modules[row]![column] = bit
    modules[column]![row] = bit
  }
}

/** N1: runs of five or more same-coloured modules, 3 points plus one per module past five. */
function penaltyRuns(modules: Grid): number {
  const size = modules.length
  let score = 0
  for (let line = 0; line < size; line++) {
    for (const byRow of [true, false]) {
      let run = 1
      for (let index = 1; index <= size; index++) {
        const previous = byRow ? modules[line]![index - 1] : modules[index - 1]![line]
        const current = index < size ? (byRow ? modules[line]![index] : modules[index]![line]) : undefined
        if (current === previous) {
          run++
        } else {
          if (run >= 5) score += 3 + (run - 5)
          run = 1
        }
      }
    }
  }
  return score
}

/** N2: every 2x2 block of one colour, 3 points. */
function penaltyBlocks(modules: Grid): number {
  const size = modules.length
  let score = 0
  for (let row = 0; row < size - 1; row++) {
    for (let column = 0; column < size - 1; column++) {
      const first = modules[row]![column]
      if (modules[row]![column + 1] === first && modules[row + 1]![column] === first && modules[row + 1]![column + 1] === first) score += 3
    }
  }
  return score
}

/** N3: the 1:1:3:1:1 finder-like run preceded or followed by four light modules, 40 points each. */
/** Whether an 11-module line carries the finder-like pattern, one module per entry. */
function matchesPattern(line: readonly boolean[], pattern: readonly boolean[]): boolean {
  return line.every((module, index) => module === pattern[index])
}

function penaltyFinderLike(modules: Grid): number {
  const size = modules.length
  const light = [false, false, false, false]
  const patterns = [
    [true, false, true, true, true, false, true, ...light],
    [...light, true, false, true, true, true, false, true],
  ]
  let score = 0
  for (let line = 0; line < size; line++) {
    const row = modules[line]!
    const column = modules.map((modulesRow) => modulesRow[line]!)
    for (let start = 0; start + 11 <= size; start++) {
      for (const pattern of patterns) {
        if (matchesPattern(row.slice(start, start + 11), pattern!)) score += 40
        if (matchesPattern(column.slice(start, start + 11), pattern!)) score += 40
      }
    }
  }
  return score
}

/** N4: deviation of the dark share from one half, in 5 percent steps, 10 points each. */
function penaltyBalance(modules: Grid): number {
  const size = modules.length
  let dark = 0
  for (const row of modules) for (const module of row) if (module) dark++
  const percent = (dark * 100) / (size * size)
  return Math.floor(Math.abs(percent - 50) / 5) * 10
}

/** Total penalty of a masked grid, the score the lowest-penalty mask minimises. */
function penalty(modules: Grid): number {
  return penaltyRuns(modules) + penaltyBlocks(modules) + penaltyFinderLike(modules) + penaltyBalance(modules)
}

/** Applies a mask to one module array in place, touching only the encoding region. */
function applyMask(modules: Grid, reserved: Grid, mask: number): void {
  const size = modules.length
  for (let row = 0; row < size; row++) for (let column = 0; column < size; column++) if (!reserved[row]![column]!) modules[row]![column] = modules[row]![column] !== maskAt(mask, row, column)
}

/** Data codewords available after error correction for a version at a level. */
function dataCapacity(version: number, ecc: QrEcc): number {
  return TOTAL_CODEWORDS[version]! - ECC_CODEWORDS[version - 1]![ECC_INDEX[ecc]]!
}

/** Total bits the text needs at a version, including the mode and character-count indicators. */
function neededBits(text: string, mode: QrMode, version: number): number {
  return 4 + countBits(mode, version) + payloadBits(text, mode).length
}

/** Encode `text` as a QR Code Model 2 symbol, or throw `FCT_E149` when it cannot be stored. */
export function qrMatrix(text: string, ecc: QrEcc, options: QrMatrixOptions = {}): QrMatrix {
  if (typeof text !== 'string' || text.length === 0) reject('QR text must be a non-empty string.')
  if (!Object.hasOwn(ECC_INDEX, ecc)) reject(`QR error-correction level must be L, M, Q or H, got ${String(ecc)}.`)
  const mask = options.mask
  if (mask !== undefined && (!Number.isInteger(mask) || mask < 0 || mask > 7)) reject(`QR mask must be an integer from 0 to 7, got ${String(mask)}.`)
  const boostEcc = options.boostEcc ?? true
  const mode = modeOf(text)
  let version = 0
  for (let candidate = 1; candidate <= 40; candidate++) {
    if (neededBits(text, mode, candidate) <= dataCapacity(candidate, ecc) * 8) {
      version = candidate
      break
    }
  }
  if (version === 0) reject(`QR text needs more than the ${dataCapacity(40, ecc) * 8} bits version 40 holds at level ${ecc}; shorten it or lower the level.`)
  let level = ecc
  if (boostEcc) {
    for (let next = ECC_INDEX[ecc] + 1; next < 4; next++) {
      if (neededBits(text, mode, version) <= dataCapacity(version, ECC_BY_INDEX[next]!) * 8) level = ECC_BY_INDEX[next]!
      else break
    }
  }
  const size = version * 4 + 17
  const codewords = interleave(dataCodewords(text, mode, version, dataCapacity(version, level)), version, level)
  const reserved = reservedGrid(size)
  const modules: Grid = Array.from({ length: size }, () => Array.from({ length: size }, () => false))
  placeFunctionPatterns(modules, reserved, version)
  placeData(modules, reserved, codewords)
  let chosen = mask ?? -1
  if (chosen < 0) {
    let best = Number.POSITIVE_INFINITY
    for (let candidate = 0; candidate < 8; candidate++) {
      applyMask(modules, reserved, candidate)
      writeFormat(modules, level, candidate)
      const score = penalty(modules)
      applyMask(modules, reserved, candidate)
      if (score < best) {
        best = score
        chosen = candidate
      }
    }
  }
  applyMask(modules, reserved, chosen)
  writeFormat(modules, level, chosen)
  if (version >= 7) writeVersion(modules, version)
  return {
    version,
    size,
    mask: chosen,
    ecc: level,
    modules: modules.map((row) => Object.freeze([...row])),
  }
}

/** Turn `text` into a QR Code as one stand-alone SVG string; `options.ecc` defaults to `'M'`. */
export function qrSvg(text: string, options: QrSvgOptions = {}): string {
  const margin = options.margin ?? 4
  if (!Number.isInteger(margin) || margin < 0) reject(`QR margin must be a non-negative integer, got ${String(margin)}.`)
  const matrix = qrMatrix(text, options.ecc ?? 'M', options)
  const total = matrix.size + margin * 2
  const pixels = options.size ?? total
  if (!Number.isFinite(pixels) || pixels <= 0) reject(`QR size must be a positive number of pixels, got ${String(pixels)}.`)
  const color = escapeAttribute(options.color ?? '#000')
  const background = options.background ?? '#fff'
  const commands: string[] = []
  matrix.modules.forEach((row, y) => {
    let start = 0
    while (start < row.length) {
      if (!row[start]) {
        start++
        continue
      }
      let end = start
      while (end < row.length && row[end]) end++
      commands.push(`M${start + margin} ${y + margin}h${end - start}v1h${start - end}z`)
      start = end
    }
  })
  const title = escapeXml(text)
  const paint = background === 'none' ? '' : `<rect width="${total}" height="${total}" fill="${escapeAttribute(background)}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels}" height="${pixels}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><title>${title}</title>${paint}<path fill="${color}" d="${commands.join('').replace(/ /g, ' ')}"/></svg>`
}

/** The 107 Code 128 symbol patterns as module strings, start codes and stop included (indices 0-106). */
const CODE128 = [
  '11011001100',
  '11001101100',
  '11001100110',
  '10010011000',
  '10010001100',
  '10001001100',
  '10011001000',
  '10011000100',
  '10001100100',
  '11001001000',
  '11001000100',
  '11000100100',
  '10110011100',
  '10011011100',
  '10011001110',
  '10111001100',
  '10011101100',
  '10011100110',
  '11001110010',
  '11001011100',
  '11001001110',
  '11011100100',
  '11001110100',
  '11101101110',
  '11101001100',
  '11100101100',
  '11100100110',
  '11101100100',
  '11100110100',
  '11100110010',
  '11011011000',
  '11011000110',
  '11000110110',
  '10100011000',
  '10001011000',
  '10001000110',
  '10110001000',
  '10001101000',
  '10001100010',
  '11010001000',
  '11000101000',
  '11000100010',
  '10110111000',
  '10110001110',
  '10001101110',
  '10111011000',
  '10111000110',
  '10001110110',
  '11101110110',
  '11010001110',
  '11000101110',
  '11011101000',
  '11011100010',
  '11011101110',
  '11101011000',
  '11101000110',
  '11100010110',
  '11101101000',
  '11101100010',
  '11100011010',
  '11101111010',
  '11001000010',
  '11110001010',
  '10100110000',
  '10100001100',
  '10010110000',
  '10010000110',
  '10000101100',
  '10000100110',
  '10110010000',
  '10110000100',
  '10011010000',
  '10011000010',
  '10000110100',
  '10000110010',
  '11000010010',
  '11001010000',
  '11110111010',
  '11000010100',
  '10001111010',
  '10100111100',
  '10010111100',
  '10010011110',
  '10111100100',
  '10011110100',
  '10011110010',
  '11110100100',
  '11110010100',
  '11110010010',
  '11011011110',
  '11011110110',
  '11110110110',
  '10101111000',
  '10100011110',
  '10001011110',
  '10111101000',
  '10111100010',
  '11110101000',
  '11110100010',
  '10111011110',
  '10111101110',
  '11101011110',
  '11110101110',
  '11010000100',
  '11010010000',
  '11010011100',
  '1100011101011',
]

const START_B = 104
const START_C = 105
const SWITCH_B = 100
const SWITCH_C = 99

/** Length of the digit run starting at `index`, capped at 99 pairs' worth. */
function digitRun(text: string, index: number): number {
  let length = 0
  while (index + length < text.length && text[index + length]! >= '0' && text[index + length]! <= '9') length++
  return length
}

/** An Even run of digits lengthens as C, but leaves an odd digit at the end that B must carry in one symbol. */
function prefersCodeC(text: string, index: number): boolean {
  const run = digitRun(text, index)
  return run >= 4 && run % 2 === 0
}

/** Symbol values for the text, set C when an even run of four or more digits starts, set B for everything else. */
function code128Values(text: string): number[] {
  const values: number[] = [prefersCodeC(text, 0) ? START_C : START_B]
  let inCodeC = values[0] === START_C
  let index = 0
  while (index < text.length) {
    if (inCodeC) {
      const run = digitRun(text, index)
      const even = Math.min(run - (run % 2), run)
      if (even >= 2) {
        for (let consumed = 0; consumed < even; consumed += 2) values.push(Number(text.slice(index + consumed, index + consumed + 2)))
        index += even
        continue
      }
      values.push(SWITCH_B)
      inCodeC = false
      continue
    }
    if (prefersCodeC(text, index)) {
      values.push(SWITCH_C)
      inCodeC = true
      continue
    }
    // Ends an odd run's leftover digit needs no lookahead: the loop re-tests C at the next position.
    values.push(text.charCodeAt(index) - 32)
    index++
  }
  return values
}

/** Render `text` as a Code 128 barcode in one stand-alone SVG string; characters outside printable ASCII throw `FCT_E149`. */
export function code128Svg(text: string, options: Code128SvgOptions = {}): string {
  if (typeof text !== 'string' || text.length === 0) reject('Code 128 text must be a non-empty string.')
  const invalid = [...text].find((character) => character < ' ' || character > '~')
  if (invalid !== undefined) reject(`Code 128 encodes printable ASCII only; ${JSON.stringify(invalid)} is out of range.`)
  const height = options.height ?? 60
  const moduleWidth = options.moduleWidth ?? 1
  const margin = options.margin ?? 10
  if (!Number.isFinite(height) || height <= 0) reject(`Code 128 height must be a positive number, got ${String(height)}.`)
  if (!Number.isFinite(moduleWidth) || moduleWidth <= 0) reject(`Code 128 module width must be a positive number, got ${String(moduleWidth)}.`)
  if (!Number.isInteger(margin) || margin < 0) reject(`Code 128 margin must be a non-negative integer, got ${String(margin)}.`)
  const showText = options.showText ?? false
  const color = escapeAttribute(options.color ?? '#000')
  const background = options.background ?? '#fff'
  const values = code128Values(text)
  const start = values[0]!
  let checksum = start
  for (let index = 1; index < values.length; index++) checksum += index * values[index]!
  const symbols = [...values, checksum % 103, 106].map((value) => CODE128[value]!)
  const bars = symbols.join('')
  const width = bars.length + margin * 2
  // 16px per 100 modules keeps the printed text readable beside the default 1px module; the bars set the SVG's actual width.
  const textPixels = showText ? Math.max(8, Math.round(width * 0.16)) : 0
  const textHeight = showText ? Math.round(textPixels * 1.25) : 0
  const totalHeight = height + textHeight
  const paint = background === 'none' ? '' : `<rect width="${width}" height="${totalHeight}" fill="${escapeAttribute(background)}"/>`
  let path = ''
  for (let index = 0; index < bars.length; ) {
    if (bars[index] === '0') {
      index++
      continue
    }
    let end = index
    while (end < bars.length && bars[end] === '1') end++
    path += `M${index + margin} 0h${end - index}v${height}h${index - end}z`
    index = end
  }
  const label = showText
    ? `<text x="${width / 2}" y="${height + textHeight * 0.8}" text-anchor="middle" font-family="monospace" font-size="${textPixels}" fill="${color}">${escapeXml(text)}</text>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width * moduleWidth}" height="${totalHeight * moduleWidth}" viewBox="0 0 ${width} ${totalHeight}" shape-rendering="crispEdges"><title>${escapeXml(text)}</title>${paint}<path fill="${color}" d="${path}"/>${label}</svg>`
}

/** Escape the five XML metacharacters so any string can sit inside markup text or a quoted attribute. */
export function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}
```
