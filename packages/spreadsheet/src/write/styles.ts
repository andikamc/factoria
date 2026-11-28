/**
 * `styles.xml` built from the styles the writer saw. A style key is the canonical JSON of the merged
 * definition, so identical styles share one `xf`: a million rows with three styles produce three entries,
 * not a million. Fonts, fills, borders and custom number formats are interned the same way.
 */

import { FactoriaError } from '@factoria-js/core'

/** Font styling options for a cell. */
export interface FontSpec {
  readonly name?: string
  readonly size?: number
  readonly bold?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
  readonly color?: string
}

export interface FillSpec {
  /** A solid fill is the usual case; `none` and `gray125` are always entries 0 and 1. */
  readonly color?: string
  readonly pattern?: 'solid' | 'none' | 'gray125'
}

export interface BorderSide {
  readonly style?: 'thin' | 'medium' | 'thick' | 'dashed' | 'dotted' | 'double' | 'hair'
  readonly color?: string
}

export interface BorderSpec {
  readonly top?: BorderSide
  readonly right?: BorderSide
  readonly bottom?: BorderSide
  readonly left?: BorderSide
}

export interface AlignmentSpec {
  readonly horizontal?: 'left' | 'center' | 'right' | 'fill' | 'justify'
  readonly vertical?: 'top' | 'center' | 'bottom'
  readonly wrapText?: boolean
  readonly indent?: number
}

export interface ProtectionSpec {
  readonly locked?: boolean
  readonly hidden?: boolean
}

export interface CellStyle {
  /** A built-in format id (`14` is `mm-dd-yy`) or a format code such as `#,##0.00`. */
  readonly numFmt?: number | string
  readonly font?: FontSpec
  readonly fill?: FillSpec
  readonly border?: BorderSpec
  readonly alignment?: AlignmentSpec
  readonly protection?: ProtectionSpec
}

/** Built-in number formats Excel knows; a custom code is added to `numFmts` with an id from 164 up. */
const BUILT_IN_FORMATS = new Set([0, 1, 2, 3, 4, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 37, 38, 39, 40, 45, 46, 47, 48, 49])

const HEX6 = /^#?([0-9a-f]{6})$/i
const HEX8 = /^([0-9a-f]{8})$/i

/** Normalises `#RRGGBB`, `RRGGBB` or `AARRGGBB` (case-insensitive) to uppercase `AARRGGBB`, or throws FCT_E136. */
export function normalizeArgb(color: string, option: string): string {
  const hex6 = HEX6.exec(color)
  if (hex6 !== null) return `FF${hex6[1]!.toUpperCase()}`
  const hex8 = HEX8.exec(color)
  if (hex8 !== null) return hex8[1]!.toUpperCase()
  throw new FactoriaError('FCT_E136', `Invalid colour "${color}" for ${option}; expected #RRGGBB, RRGGBB or AARRGGBB.`, { meta: { option, value: color } })
}

/** Validates every colour property inside a `CellStyle`, throwing FCT_E136 on the first invalid value. */
export function validateStyleColors(style: CellStyle, prefix = ''): void {
  const name = (field: string): string => (prefix === '' ? field : `${prefix}.${field}`)
  if (style.font?.color !== undefined) normalizeArgb(style.font.color, name('font.color'))
  if (style.fill?.color !== undefined) normalizeArgb(style.fill.color, name('fill.color'))
  if (style.border?.top?.color !== undefined) normalizeArgb(style.border.top.color, name('border.top.color'))
  if (style.border?.right?.color !== undefined) normalizeArgb(style.border.right.color, name('border.right.color'))
  if (style.border?.bottom?.color !== undefined) normalizeArgb(style.border.bottom.color, name('border.bottom.color'))
  if (style.border?.left?.color !== undefined) normalizeArgb(style.border.left.color, name('border.left.color'))
}

const booleanTag = (name: string, value: boolean | undefined): string => (value === true ? `<${name}/>` : '')

const fontXml = (font: FontSpec): string =>
  `<font>${booleanTag('b', font.bold)}${booleanTag('i', font.italic)}${booleanTag('u', font.underline)}${booleanTag('strike', font.strike)}` +
  `<sz val="${font.size ?? 11}"/>${font.color === undefined ? '' : `<color rgb="${normalizeArgb(font.color, 'font.color')}"/>`}<name val="${(font.name ?? 'Calibri').replace(/[<>&"]/g, '')}"/></font>`

const fillXml = (fill: FillSpec): string => {
  const pattern = fill.pattern ?? (fill.color === undefined ? 'none' : 'solid')
  if (pattern === 'none') return '<fill><patternFill patternType="none"/></fill>'
  if (pattern === 'gray125') return '<fill><patternFill patternType="gray125"/></fill>'
  return `<fill><patternFill patternType="solid">${fill.color === undefined ? '' : `<fgColor rgb="${normalizeArgb(fill.color, 'fill.color')}"/>`}<bgColor indexed="64"/></patternFill></fill>`
}

const sideXml = (tag: string, side: BorderSide | undefined): string =>
  side?.style === undefined ? `<${tag}/>` : `<${tag} style="${side.style}">${side.color === undefined ? '' : `<color rgb="${normalizeArgb(side.color, `border.${tag}.color`)}"/>`}</${tag}>`

const borderXml = (border: BorderSpec): string =>
  `<border>${sideXml('left', border.left)}${sideXml('right', border.right)}${sideXml('top', border.top)}${sideXml('bottom', border.bottom)}<diagonal/></border>`

const alignmentXml = (alignment: AlignmentSpec | undefined, protection: ProtectionSpec | undefined): string => {
  const attributes: string[] = []
  if (alignment?.horizontal !== undefined) attributes.push(`horizontal="${alignment.horizontal}"`)
  if (alignment?.vertical !== undefined) attributes.push(`vertical="${alignment.vertical}"`)
  if (alignment?.wrapText === true) attributes.push('wrapText="1"')
  if (alignment?.indent !== undefined) attributes.push(`indent="${alignment.indent}"`)
  const inner = protection === undefined ? '' : `<protection${protection.locked === false ? ' locked="0"' : ''}${protection.hidden === true ? ' hidden="1"' : ''}/>`
  if (attributes.length === 0 && inner === '') return ''
  return `<alignment${attributes.length === 0 ? '' : ` ${attributes.join(' ')}`}/>${inner}`
}

export interface StyleTable {
  /** The `s` index for a style, registering it on first use. `undefined` and `{}` are index 0. */
  index(style: CellStyle | undefined): number
  /** The `styles.xml` part for the styles registered so far. */
  xml(): string
}

/** The index of `spec` in `list`, adding it on first use: identical specs share one entry. */
function intern<T>(list: T[], index: Map<string, number>, spec: T): number {
  const key = JSON.stringify(spec)
  const found = index.get(key)
  if (found !== undefined) return found
  const next = list.length
  list.push(spec)
  index.set(key, next)
  return next
}

export function createStyleTable(): StyleTable {
  const keys: string[] = []
  const byKey = new Map<string, number>()
  const fonts: FontSpec[] = [{}]
  const fontIndex = new Map<string, number>([['{}', 0]])
  const fills: FillSpec[] = [{ pattern: 'none' }, { pattern: 'gray125' }]
  const fillIndex = new Map<string, number>([['{"pattern":"none"}', 0], ['{"pattern":"gray125"}', 1]])
  const borders: BorderSpec[] = [{}]
  const borderIndex = new Map<string, number>([['{}', 0]])
  const customFormats: { id: number; code: string }[] = []
  const customIndex = new Map<string, number>()
  const xfs: { style: CellStyle; numFmtId: number; fontId: number; fillId: number; borderId: number }[] = []

  const numFmtIdOf = (numFmt: number | string | undefined): number => {
    if (numFmt === undefined) return 0
    if (typeof numFmt === 'number') return numFmt
    const known = customIndex.get(numFmt)
    if (known !== undefined) return known
    const id = 164 + customFormats.length
    customFormats.push({ id, code: numFmt })
    customIndex.set(numFmt, id)
    return id
  }

  return {
    index(style) {
      if (style === undefined || Object.keys(style).length === 0) return 0
      validateStyleColors(style)
      const key = JSON.stringify(style)
      const found = byKey.get(key)
      if (found !== undefined) return found
      const entry = {
        style,
        numFmtId: numFmtIdOf(style.numFmt),
        fontId: style.font === undefined ? 0 : intern(fonts, fontIndex, style.font),
        fillId: style.fill === undefined ? 0 : intern(fills, fillIndex, style.fill),
        borderId: style.border === undefined ? 0 : intern(borders, borderIndex, style.border),
      }
      const next = xfs.length + 1 // 0 is the default xf
      xfs.push(entry)
      keys.push(key)
      byKey.set(key, next)
      return next
    },
    xml() {
      const numFmts = customFormats.length === 0 ? '' : `<numFmts count="${customFormats.length}">${customFormats.map((format) => `<numFmt numFmtId="${format.id}" formatCode="${format.code.replace(/[<>&"]/g, (char) => (char === '"' ? '&quot;' : char === '<' ? '&lt;' : char === '>' ? '&gt;' : '&amp;'))}"/>`).join('')}</numFmts>`
      const defaultXf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
      const body = xfs
        .map((xf) => {
          const applyNumber = xf.numFmtId !== 0 && BUILT_IN_FORMATS.has(xf.numFmtId) ? ' applyNumberFormat="1"' : xf.numFmtId !== 0 ? ' applyNumberFormat="1"' : ''
          const applyFont = xf.fontId !== 0 ? ' applyFont="1"' : ''
          const applyFill = xf.fillId !== 0 ? ' applyFill="1"' : ''
          const applyBorder = xf.borderId !== 0 ? ' applyBorder="1"' : ''
          const extra = alignmentXml(xf.style.alignment, xf.style.protection)
          const applyAlignment = xf.style.alignment === undefined ? '' : ' applyAlignment="1"'
          const applyProtection = xf.style.protection === undefined ? '' : ' applyProtection="1"'
          return `<xf numFmtId="${xf.numFmtId}" fontId="${xf.fontId}" fillId="${xf.fillId}" borderId="${xf.borderId}" xfId="0"${applyNumber}${applyFont}${applyFill}${applyBorder}${applyAlignment}${applyProtection}>${extra}</xf>`
        })
        .join('')
      return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        numFmts +
        `<fonts count="${fonts.length}">${fonts.map(fontXml).join('')}</fonts>` +
        `<fills count="${fills.length}">${fills.map(fillXml).join('')}</fills>` +
        `<borders count="${borders.length}">${borders.map(borderXml).join('')}</borders>` +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        `<cellXfs count="${xfs.length + 1}">${defaultXf}${body}</cellXfs>` +
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
        '<dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>' +
        '</styleSheet>'
      )
    },
  }
}

// `keys` is kept for a future re-use path (writing a second workbook with the same styles); the writer
// creates one table per workbook, so it only documents that indexes are stable within one file.
void 0
