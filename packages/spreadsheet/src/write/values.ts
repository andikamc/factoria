/**
 * Cell values to SpreadsheetML. Strings are written inline (`t="inlineStr"`), never through a shared-string
 * table: that table is what makes streaming writers grow with the row count.
 *
 * Dates become serial numbers. A `Date`, `Temporal.Instant` or `Temporal.ZonedDateTime` is an instant and is
 * shown as the wall-clock time in the workbook's `timezone` (or, for a ZonedDateTime, its own zone);
 * `Temporal.PlainDate` and `PlainDateTime` are already wall-clock values and are never shifted.
 */
import { FactoriaError } from '@factoria-js/core'
import { clipCellText, escapeText } from '../xml/escape.ts'
import type { PictureValue } from './picture-types.ts'

const MS_PER_DAY = 86_400_000
/** Days from 1899-12-30 (the 1900 system's day 0, which absorbs Excel's 1900 leap-year bug) to 1970-01-01. */
const EPOCH_1900 = 25_569
/** Days from 1904-01-01 to 1970-01-01. */
const EPOCH_1904 = 24_107
const MAX_SAFE = 9_007_199_254_740_991n

export interface FormulaValue {
  /** The formula without the leading `=`, e.g. `SUM(A2:A10)`. */
  readonly formula: string
  /** The cached result shown until Excel recalculates. */
  readonly result?: number | string | boolean | null
}

export interface LinkValue {
  readonly text: string
  readonly hyperlink: string
}

export interface ErrorValue {
  readonly error: '#NULL!' | '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#NUM!' | '#N/A'
}

export type CellValue =
  | null
  | undefined
  | number
  | bigint
  | string
  | boolean
  | Date
  | Temporal.Instant
  | Temporal.ZonedDateTime
  | Temporal.PlainDate
  | Temporal.PlainDateTime
  | FormulaValue
  | LinkValue
  | ErrorValue
  | PictureValue
  /** Binary data: written as an empty cell (with its style), since it has no text form. */
  | ArrayBufferView

export interface SerialOptions {
  /** IANA zone for instants. Default `UTC`. */
  readonly timezone: string
  readonly date1904: boolean
}

interface WallClock {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly millisecond: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** Wall-clock fields of an epoch instant in `timeZone`, independent of the process zone. */
export function wallClock(epochMs: number, timeZone: string): WallClock {
  if (timeZone === 'UTC') {
    const date = new Date(epochMs)
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: date.getUTCHours(), minute: date.getUTCMinutes(), second: date.getUTCSeconds(), millisecond: date.getUTCMilliseconds() }
  }
  let formatter = formatters.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })
    formatters.set(timeZone, formatter)
  }
  const fields: Record<string, number> = {}
  for (const part of formatter.formatToParts(new Date(epochMs))) if (part.type !== 'literal') fields[part.type] = Number(part.value)
  return { year: fields.year!, month: fields.month!, day: fields.day!, hour: fields.hour! % 24, minute: fields.minute!, second: fields.second!, millisecond: ((epochMs % 1000) + 1000) % 1000 }
}

/** The spreadsheet serial of a wall-clock time. */
export function serialOf(clock: WallClock, date1904: boolean): number {
  const asUtc = Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second, clock.millisecond)
  return asUtc / MS_PER_DAY + (date1904 ? EPOCH_1904 : EPOCH_1900)
}

/** `A`, …, `Z`, `AA`, … for a zero-based column index. */
export function columnLetter(index: number): string {
  let name = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}

/** Which kind of date a value is, so the writer can pick a date or a date-time format. */
export type DateKind = 'date' | 'datetime' | undefined

const isZoned = (value: object): value is Temporal.ZonedDateTime => value instanceof Temporal.ZonedDateTime
const isInstant = (value: object): value is Temporal.Instant => value instanceof Temporal.Instant
const isPlainDate = (value: object): value is Temporal.PlainDate => value instanceof Temporal.PlainDate
const isPlainDateTime = (value: object): value is Temporal.PlainDateTime => value instanceof Temporal.PlainDateTime

export function dateKindOf(value: CellValue): DateKind {
  if (value === null || value === undefined || typeof value !== 'object') return undefined
  if (value instanceof Date || isInstant(value) || isZoned(value) || isPlainDateTime(value)) return 'datetime'
  if (isPlainDate(value)) return 'date'
  return undefined
}

/** The serial of a date-like value, or `undefined` when it is not one (or is an invalid `Date`). */
export function serialOfValue(value: CellValue, options: SerialOptions): number | undefined {
  if (value === null || value === undefined || typeof value !== 'object') return undefined
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : serialOf(wallClock(value.getTime(), options.timezone), options.date1904)
  if (isInstant(value)) return serialOf(wallClock(value.epochMilliseconds, options.timezone), options.date1904)
  if (isZoned(value)) return serialOf({ year: value.year, month: value.month, day: value.day, hour: value.hour, minute: value.minute, second: value.second, millisecond: value.millisecond }, options.date1904)
  if (isPlainDateTime(value)) return serialOf({ year: value.year, month: value.month, day: value.day, hour: value.hour, minute: value.minute, second: value.second, millisecond: value.millisecond }, options.date1904)
  if (isPlainDate(value)) return serialOf({ year: value.year, month: value.month, day: value.day, hour: 0, minute: 0, second: 0, millisecond: 0 }, options.date1904)
  return undefined
}

/** A number as `<v>` text: integers exactly, others to 15 significant digits (Excel's precision). */
export function numberText(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return String(value)
  return String(Number(value.toPrecision(15)))
}

const NUMBER_TEXT = /^-?(0|[1-9]\d*)(\.\d+)?$/
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/
const DATETIME_TEXT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/

/**
 * A string of a column with `as` as the value it names, or the string itself when it does not parse. A number
 * with more than 15 significant digits stays text, so no precision is lost. Never throws.
 */
export function typedText(text: string, as: 'number' | 'date' | 'datetime' | 'auto'): CellValue {
  const trimmed = text.trim()
  if (as === 'auto') {
    const asNumber = typedText(text, 'number')
    if (typeof asNumber === 'number') return asNumber
    const asDate = typedText(text, 'date')
    if (typeof asDate !== 'string') return asDate
    return typedText(text, 'datetime')
  }
  if (as === 'number') {
    if (!NUMBER_TEXT.test(trimmed)) return text
    const digits = trimmed.replace('-', '').replace('.', '').replace(/^0+/, '')
    if (digits.length > 15) return text
    return Number(trimmed)
  }
  if (as === 'date') {
    if (!DATE_TEXT.test(trimmed)) return text
    try {
      return Temporal.PlainDate.from(trimmed, { overflow: 'reject' })
    } catch {
      return text
    }
  }
  if (!DATETIME_TEXT.test(trimmed)) return text
  try {
    return Temporal.PlainDateTime.from(trimmed.replace('T', ' '), { overflow: 'reject' })
  } catch {
    return text
  }
}

/** A string as an Excel formula literal: `"a ""b"""`. */
const quote = (text: string): string => `"${text.replaceAll('"', '""')}"`

/** Excel's limit for string arguments in a formula (`IMAGE()`, `HYPERLINK()`). */
const MAX_FORMULA_STRING = 255

/** True when both the hyperlink target and label fit inside Excel's 255-character formula string limit. */
export const isHyperlinkFormula = (value: LinkValue): boolean =>
  value.hyperlink.length <= MAX_FORMULA_STRING && value.text.length <= MAX_FORMULA_STRING

/**
 * A cell that shows a picture from a URL with Excel's `IMAGE()` function: nothing is embedded, so the file stays
 * small. Excel fetches the picture when the workbook opens, so this works only in Excel 365, Excel 2024, Excel
 * for the web and mobile, needs the network, and takes only an `https` URL that is not redirected and needs no
 * sign-in. Other versions show an error. For a picture every version shows, use a `{ picture }` cell.
 * A URL over 255 characters is refused with FCT_E136.
 */
export function imageFormula(url: string, alt?: string): FormulaValue {
  if (url.length > MAX_FORMULA_STRING) {
    throw new FactoriaError('FCT_E136', `IMAGE() takes a URL of at most ${MAX_FORMULA_STRING} characters; this one has ${url.length}.`, { meta: { limit: 'imageUrl', length: url.length } })
  }
  return { formula: `_xlfn.IMAGE(${quote(url)}${alt === undefined ? '' : `,${quote(alt)}`})` }
}

const inline = (reference: string, style: string, text: string): string => {
  const clipped = clipCellText(text)
  const space = clipped !== clipped.trim() ? ' xml:space="preserve"' : ''
  return `<c r="${reference}"${style} t="inlineStr"><is><t${space}>${escapeText(clipped)}</t></is></c>`
}

/**
 * One `<c>` element, or `''` for an empty unstyled cell. `styleIndex` is the cell's `s`; date values must
 * already carry a date style (the worksheet picks it), because a serial without one shows as a number.
 */
export function cellXml(reference: string, value: CellValue, styleIndex: number, options: SerialOptions): string {
  const style = styleIndex === 0 ? '' : ` s="${styleIndex}"`
  if (value === null || value === undefined) return style === '' ? '' : `<c r="${reference}"${style}/>`
  switch (typeof value) {
    case 'number':
      // NaN and ±Infinity cannot be stored: the cell stays empty rather than corrupting the file.
      if (!Number.isFinite(value)) return style === '' ? '' : `<c r="${reference}"${style}/>`
      return `<c r="${reference}"${style}><v>${numberText(value)}</v></c>`
    case 'bigint':
      // Above 2^53 a number would lose digits, so it is written as text.
      return value <= MAX_SAFE && value >= -MAX_SAFE ? `<c r="${reference}"${style}><v>${value.toString()}</v></c>` : inline(reference, style, value.toString())
    case 'boolean':
      return `<c r="${reference}"${style} t="b"><v>${value ? 1 : 0}</v></c>`
    case 'string':
      return inline(reference, style, value)
    case 'object': {
      const serial = serialOfValue(value, options)
      if (serial !== undefined) return `<c r="${reference}"${style}><v>${numberText(serial)}</v></c>`
      if (value instanceof Date) return style === '' ? '' : `<c r="${reference}"${style}/>` // an invalid Date
      if ('picture' in value) {
        // The cell is complete without its picture: its link, or its text alone, or nothing.
        if (value.link !== undefined) return cellXml(reference, { text: value.text ?? value.link, hyperlink: value.link }, styleIndex, options)
        return cellXml(reference, value.text, styleIndex, options)
      }
      if ('formula' in value) {
        const cached = value.result
        const formula = `<f>${escapeText(value.formula.replace(/^=/, ''))}</f>`
        if (cached === null || cached === undefined) return `<c r="${reference}"${style}>${formula}</c>`
        if (typeof cached === 'number') return `<c r="${reference}"${style}>${formula}<v>${numberText(cached)}</v></c>`
        if (typeof cached === 'boolean') return `<c r="${reference}"${style} t="b">${formula}<v>${cached ? 1 : 0}</v></c>`
        return `<c r="${reference}"${style} t="str">${formula}<v>${escapeText(clipCellText(cached))}</v></c>`
      }
      if ('hyperlink' in value) {
        if (!isHyperlinkFormula(value)) return inline(reference, style, value.text)
        // A HYPERLINK() formula keeps no per-cell state, unlike a relationship per link; the cached text
        // is what shows before recalculation.
        const label = clipCellText(value.text)
        return `<c r="${reference}"${style} t="str"><f>${escapeText(`HYPERLINK(${quote(value.hyperlink)},${quote(label)})`)}</f><v>${escapeText(label)}</v></c>`
      }
      if ('error' in value) return `<c r="${reference}"${style} t="e"><v>${escapeText(value.error)}</v></c>`
      // Binary data has no text form: the cell stays empty (with its style) rather than holding JSON of the bytes.
      if (ArrayBuffer.isView(value)) return style === '' ? '' : `<c r="${reference}"${style}/>`
      return inline(reference, style, JSON.stringify(value))
    }
    default:
      return inline(reference, style, String(value))
  }
}
