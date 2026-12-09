import { code128Symbols, code128Widths } from './code128.ts'
import { qrMatrix } from './qr.ts'
import type { QrEcc, QrMatrix, QrMatrixOptions } from './qr.ts'

/** Escapes text for use inside SVG attribute values and text nodes. */
export function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

const COLOR_RE = /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|[a-zA-Z]{3,20})$/

function checkColor(value: string, name: string): string {
  if (!COLOR_RE.test(value)) throw new RangeError(`${name} must be a hex colour or a CSS colour name`)
  return value
}

/** Options for {@link qrSvg}. */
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

/** Runs of dark modules in a row, as `[x, y, length]`, merged horizontally. */
function darkRuns(matrix: QrMatrix, margin: number): [number, number, number][] {
  const runs: [number, number, number][] = []
  matrix.modules.forEach((row, y) => {
    let x = 0
    while (x < row.length) {
      if (!row[x]) {
        x++
        continue
      }
      const start = x
      while (x < row.length && row[x]) x++
      runs.push([start + margin, y + margin, x - start])
    }
  })
  return runs
}

/** Renders text as a QR code SVG: one `<path>` of run-length rectangles, with a quiet zone and no external references. */
export function qrSvg(text: string, options: QrSvgOptions = {}): string {
  const margin = options.margin ?? 4
  if (!Number.isInteger(margin) || margin < 0 || margin > 100) throw new RangeError('margin must be an integer from 0 to 100')
  const color = checkColor(options.color ?? '#000', 'color')
  const background = options.background ?? '#fff'
  if (background !== 'none') checkColor(background, 'background')
  const matrix = qrMatrix(text, options.ecc ?? 'M', options)
  const total = matrix.size + margin * 2
  const size = options.size ?? total
  if (!Number.isFinite(size) || size <= 0) throw new RangeError('size must be a positive number')
  const d = darkRuns(matrix, margin)
    .map(([x, y, w]) => `M${x} ${y}h${w}v1h-${w}z`)
    .join('')
  const bg = background === 'none' ? '' : `<rect width="${total}" height="${total}" fill="${escapeXml(background)}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">${bg}<path fill="${escapeXml(color)}" d="${d}"/></svg>`
}

/** Options for {@link code128Svg}. */
export interface Code128SvgOptions {
  /** Bar height in pixels. Default `60`. */
  readonly height?: number
  /** Width of the narrowest bar (one module) in pixels. Default `1`. */
  readonly moduleWidth?: number
  /** Print the encoded text below the bars. Default `false`. */
  readonly showText?: boolean
  /** Quiet zone, in modules, on the left and right. Default `10`, the standard minimum. */
  readonly quietZone?: number
}

/** Renders text as a Code 128 barcode SVG, with B and C code sets and a checksum. Text is escaped. */
export function code128Svg(text: string, options: Code128SvgOptions = {}): string {
  const height = options.height ?? 60
  const moduleWidth = options.moduleWidth ?? 1
  const quiet = options.quietZone ?? 10
  if (!(height > 0) || !(moduleWidth > 0) || !Number.isInteger(quiet) || quiet < 0) throw new RangeError('invalid Code 128 options')
  const widths = code128Widths(code128Symbols(text))
  const modules = widths.reduce((sum, w) => sum + w, 0)
  const total = modules + quiet * 2
  const textHeight = options.showText === true ? Math.ceil(height * 0.2) + 14 : 0
  let x = quiet
  let bars = ''
  widths.forEach((w, i) => {
    if (i % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="${height}"/>`
    x += w
  })
  const label = options.showText === true ? `<text x="${total / 2}" y="${height + 14}" font-family="monospace" font-size="12" text-anchor="middle">${escapeXml(text)}</text>` : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total * moduleWidth}" height="${height + textHeight}" viewBox="0 0 ${total} ${height + textHeight}" shape-rendering="crispEdges"><g fill="#000">${bars}</g>${label}</svg>`
}
