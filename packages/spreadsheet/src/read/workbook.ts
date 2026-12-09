/**
 * The streaming workbook reader. The ZIP is opened through its central directory, so entry order does not
 * matter and nothing is copied to a temporary file. The workbook, its relationships, the styles and the
 * shared strings are read first (bounded by the limits); then each chosen sheet is inflated and tokenized
 * as a stream and its rows are yielded as they close.
 *
 * Every failure is a FactoriaError: FCT_E134 for a limit (meta.limit names it), FCT_E135 for a file that
 * is not a readable workbook or lacks the requested sheet or header.
 */
import { FactoriaError } from '@factoria-js/core'
import { DEFAULT_LIMITS, ZipArchive, ZipFormatError, ZipLimitError } from '../zip/reader.ts'
import type { ReadLimits as ZipLimits } from '../zip/reader.ts'
import { XmlScanError, XmlScanner, scanXml } from '../xml/scan.ts'

export type ReadValue = string | number | boolean | Date | null

export interface ReadLimits extends ZipLimits {
  /** Bytes the shared-string table may hold in memory. Default 256 MiB. */
  readonly sharedStringBytes?: number
  /** Rows a sheet may yield. Default unlimited. */
  readonly rows?: number
}

/** A read error as the message hook sees it: its stable code, its reason and the values the message uses. */
export interface ReadErrorInfo {
  readonly code: string
  readonly reason: string
  readonly meta: Readonly<Record<string, unknown>>
}

export interface ReadOptions {
  /**
   * Replaces the English text of a read error. Return the translated message for `error`, or `undefined` to keep
   * the English default. The code, reason and meta are unchanged, so an app can branch on them too.
   */
  readonly messages?: (error: ReadErrorInfo) => string | undefined
  /** Sheets to read, by name (case-insensitive) or zero-based index, in this order. Default: the first. */
  readonly sheets?: readonly (string | number)[]
  /**
   * The first of these sheets that exists is read, in this order (same matching as `sheets`). None existing is
   * FCT_E135 naming all of them. Cannot be given together with `sheets`.
   */
  readonly sheetAny?: readonly (string | number)[]
  /**
   * `'none'` (default) yields arrays; `'raw'` uses the first non-empty row as object keys as written;
   * `'slug'` makes them lower_snake_case and unique (`col_N` for a blank header).
   */
  readonly headers?: 'none' | 'raw' | 'slug'
  /**
   * `'value'` (default): numbers as numbers, dates as `Date`, booleans as booleans.
   * `'php'`: every value as the string PHP's spreadsheet readers produce (numbers as PHP 7 `(string)` with
   * precision 14, dates as `Y-m-d` or `Y-m-d H:i:s`, booleans as `'1'`/`'0'`), for apps that replace a PHP importer.
   */
  readonly values?: 'value' | 'php'
  /** Skip rows whose cells are all empty. Default true. */
  readonly skipEmptyRows?: boolean
  /**
   * With a header: `'keep'` (default) keeps cells past the last header as `col_N`; `'drop'` ignores them,
   * so every row has exactly the header's keys (what PHP importers and fixed staging tables expect).
   */
  readonly extraCells?: 'keep' | 'drop'
  /**
   * Called once with the sheet name, the header keys and the header's original texts (`labels[i]` is the text
   * `keys[i]` came from, `''` for a blank cell), before the first row (also for a sheet with no rows).
   */
  readonly onHeader?: (header: { readonly sheet: string; readonly keys: readonly string[]; readonly labels: readonly string[] }) => void
  readonly limits?: ReadLimits
  readonly signal?: AbortSignal
}

export interface SheetRow<T = readonly ReadValue[] | Readonly<Record<string, ReadValue>>> {
  readonly sheet: string
  /** One-based row number in the sheet, as Excel shows it. */
  readonly row: number
  readonly values: T
}

export interface SheetInfo {
  readonly name: string
  readonly index: number
  readonly state: 'visible' | 'hidden' | 'veryHidden'
}

/** The one place a read error gets its message: the app's `messages` hook first, the English default otherwise. */
const readError = (
  code: 'FCT_E134' | 'FCT_E135',
  reason: string,
  english: string,
  meta: Record<string, unknown>,
  messages: ReadOptions['messages'],
  cause?: unknown,
): FactoriaError => {
  const translated = messages?.({ code, reason, meta: { ...meta } })
  const message = translated === undefined ? english : translated
  return new FactoriaError(code, message, { expose: true, meta: { ...meta, reason }, ...(cause === undefined ? {} : { cause }) })
}

const notWorkbook = (reason: string, english: string, meta: Record<string, unknown> = {}, messages?: ReadOptions['messages'], cause?: unknown): FactoriaError =>
  readError('FCT_E135', reason, english, meta, messages, cause)

const overLimit = (limit: string, english: string, messages?: ReadOptions['messages']): FactoriaError => readError('FCT_E134', 'limit', english, { limit }, messages)

const wrap = (error: unknown, messages?: ReadOptions['messages']): unknown => {
  if (error instanceof FactoriaError) return error
  if (error instanceof ZipLimitError) return overLimit(error.limit, error.message, messages)
  if (error instanceof ZipFormatError || error instanceof XmlScanError) return notWorkbook('not-readable', `The file is not a readable workbook: ${error.message}`, {}, messages, error)
  if (error instanceof Error && /incorrect header check|invalid (stored|distance|block|code)|unexpected end of file/i.test(error.message)) {
    return notWorkbook('corrupt-part', 'The file is not a readable workbook: a compressed part is corrupt.', {}, messages, error)
  }
  return error
}

/** Excel's built-in number formats that show dates or times. */
const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])

/** A custom format shows a date when it has d, m, y, h or s outside quotes, brackets and escapes. */
export function isDateFormat(code: string): boolean {
  const clean = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '').replace(/_./g, '')
  return /[dmyhs]/i.test(clean)
}

/**
 * The double's exact decimal value as digits and an exponent: `value = 0.d1d2d3… × 10^(exponent + 1)`, i.e.
 * the first digit is at power `exponent`. Every finite double is `m × 2^e` with integer `m`, so its
 * decimal expansion is finite and BigInt gives all of it without rounding.
 */
function exactDigits(value: number): { readonly digits: string; readonly exponent: number } {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, Math.abs(value))
  const bits = view.getBigUint64(0)
  const biased = Number((bits >> 52n) & 0x7ffn)
  const fraction = bits & 0xfffffffffffffn
  // m × 2^e: subnormals have no implicit leading 1 and the smallest exponent.
  const m = biased === 0 ? fraction : fraction | (1n << 52n)
  const e = (biased === 0 ? 1 : biased) - 1075
  // m × 2^e = (m × 5^-e) / 10^-e when e < 0, else m × 2^e exactly.
  const integer = e >= 0 ? m << BigInt(e) : m * 5n ** BigInt(-e)
  const scale = e >= 0 ? 0 : -e
  const text = integer.toString()
  return { digits: text, exponent: text.length - 1 - scale }
}

/**
 * `value` to 14 significant digits the way PHP's `zend_gcvt` does: it rounds the exact decimal value, so a
 * true tie goes to the even digit. JavaScript's `toPrecision` rounds a tie up and stops at the shortest
 * round-trip digits, which differs on ties (`12345678901234.5`) and on subnormals (`5e-324`).
 */
function significant14(value: number): { readonly digits: string; readonly exponent: number } {
  const { digits, exponent } = exactDigits(value)
  if (digits.length <= 14) return { digits, exponent }
  const head = BigInt(digits.slice(0, 14))
  const next = digits.charCodeAt(14) - 48
  const restNonZero = /[1-9]/.test(digits.slice(15))
  const roundUp = next > 5 || (next === 5 && (restNonZero || head % 2n === 1n))
  const kept = (roundUp ? head + 1n : head).toString()
  // 99999999999999.5 rounds to 100000000000000: one more digit, so the exponent moves up.
  return kept.length > 14 ? { digits: kept.slice(0, 14), exponent: exponent + 1 } : { digits: kept, exponent }
}

/** PHP 7 `(string)$float` with `precision = 14`, matched digit for digit against PHP 8.4. */
export function phpNumber(value: number): string {
  if (!Number.isFinite(value)) return value > 0 ? 'INF' : value < 0 ? '-INF' : 'NAN'
  // A whole number that fits PHP's 64-bit int is read as an int, so PHP prints every digit exactly.
  // PHP_INT_MAX is 2^63 − 1, which no double can hold; 2^63 is the exact first double past it.
  if (Number.isInteger(value) && Math.abs(value) < 2 ** 63) return BigInt(value).toString()
  const sign = value < 0 ? '-' : ''
  const { digits: raw, exponent } = significant14(value)
  const digits = raw.replace(/0+$/, '') || '0'
  // 15 or more integer digits, or below 1e-4: E notation, and the mantissa always has a fraction ("1.0E+20").
  if (exponent < -4 || exponent >= 14) return `${sign}${digits[0]}.${digits.length > 1 ? digits.slice(1) : '0'}E${exponent < 0 ? '-' : '+'}${Math.abs(exponent)}`
  if (exponent < 0) return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`
  const whole = digits.slice(0, exponent + 1).padEnd(exponent + 1, '0')
  const fraction = digits.slice(exponent + 1)
  return `${sign}${whole}${fraction === '' ? '' : `.${fraction}`}`
}

/** `Y-m-d` at midnight, else `Y-m-d H:i:s`, read as wall-clock (UTC) fields. */
export function phpDate(value: Date): string {
  const iso = new Date(Math.round(value.getTime() / 1000) * 1000).toISOString()
  const time = iso.slice(11, 19)
  return time === '00:00:00' ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${time}`
}

/** lower_snake_case ASCII key: `"Nama Toko (Utama)"` → `nama_toko_utama`. */
export function slugHeader(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/-+/g, '_')
    .toLowerCase()
    .replace(/[^._a-z0-9\s]+/g, '')
    .replace(/[_\s]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/** Unique keys for a header row: blanks become `col_N`, repeats get `_2`, `_3`. */
export function headerKeys(cells: readonly ReadValue[], mode: 'raw' | 'slug'): string[] {
  const seen = new Map<string, number>()
  return cells.map((cell, index) => {
    let key = mode === 'slug' ? slugHeader(cell) : cell === null ? '' : String(cell instanceof Date ? phpDate(cell) : cell).trim()
    if (key === '') key = `col_${index + 1}`
    const count = seen.get(key)
    seen.set(key, (count ?? 0) + 1)
    return count === undefined ? key : `${key}_${count + 1}`
  })
}

/** Zero-based column of an `A1` reference. */
export function columnIndex(reference: string): number {
  let index = 0
  for (const char of reference) {
    const code = char.charCodeAt(0)
    if (code >= 65 && code <= 90) index = index * 26 + (code - 64)
    else if (code >= 97 && code <= 122) index = index * 26 + (code - 96)
    else break
  }
  return index - 1
}

const MAX_DATE_MS = 8.64e15

const serialToDate = (serial: number, date1904: boolean): Date | undefined => {
  const ms = Math.round((serial - (date1904 ? 24_107 : 25_569)) * 86_400) * 1000
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return undefined
  return new Date(ms)
}

interface FontStyle {
  bold: boolean
  italic: boolean
  color?: string
}

interface StyleXf {
  readonly numFmtId: number
  readonly fontId: number
  readonly fillId: number
}

/** The parts of `styles.xml` that `readCellStyles` looks up: custom formats, fonts, fills and cell formats. */
interface StyleBook {
  readonly formats: ReadonlyMap<number, string>
  readonly fonts: readonly FontStyle[]
  readonly fills: readonly { readonly color?: string }[]
  readonly xfs: readonly StyleXf[]
}

interface Catalog {
  readonly sheets: readonly (SheetInfo & { readonly path: string })[]
  readonly date1904: boolean
  readonly dateStyles: readonly boolean[]
  readonly shared: readonly string[]
  readonly styles: StyleBook
}

/** `b` and `i` are on unless their `val` is `0` or `false` (`<b/>` alone is on). */
const isOn = (value: string | undefined): boolean => value === undefined || (value !== '0' && value !== 'false')

/** Resolves `target` of a workbook relationship to an archive path (`worksheets/sheet1.xml` → `xl/worksheets/sheet1.xml`). */
const resolvePart = (target: string): string => {
  if (target.startsWith('/')) return target.slice(1)
  const parts: string[] = ['xl']
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop()
    else if (segment !== '.' && segment !== '') parts.push(segment)
  }
  return parts.join('/')
}

async function readCatalog(archive: ZipArchive, limits: Required<Pick<ReadLimits, 'sharedStringBytes'>>, messages: ReadOptions['messages']): Promise<Catalog> {
  if (!archive.has('xl/workbook.xml')) throw notWorkbook('not-xlsx', 'The file is not an XLSX workbook: it has no xl/workbook.xml.', {}, messages)
  const relations = new Map<string, string>()
  if (archive.has('xl/_rels/workbook.xml.rels')) {
    scanXml(await archive.text('xl/_rels/workbook.xml.rels'), {
      open: (name, attributes) => {
        if (name === 'Relationship' && attributes.Id !== undefined && attributes.Target !== undefined) relations.set(attributes.Id, resolvePart(attributes.Target))
      },
      close: () => undefined,
      text: () => undefined,
    })
  }
  const sheets: (SheetInfo & { path: string })[] = []
  let date1904 = false
  scanXml(await archive.text('xl/workbook.xml'), {
    open: (name, attributes) => {
      if (name === 'workbookPr') date1904 = attributes.date1904 === '1' || attributes.date1904 === 'true'
      if (name === 'sheet') {
        const id = attributes.id ?? ''
        const path = relations.get(id) ?? `xl/worksheets/sheet${sheets.length + 1}.xml`
        const state = attributes.state === 'hidden' || attributes.state === 'veryHidden' ? attributes.state : 'visible'
        sheets.push({ name: attributes.name ?? `Sheet${sheets.length + 1}`, index: sheets.length, state, path })
      }
    },
    close: () => undefined,
    text: () => undefined,
  })

  const dateStyles: boolean[] = []
  const formats = new Map<number, string>()
  const fonts: FontStyle[] = []
  const fills: { color?: string }[] = []
  const xfs: StyleXf[] = []
  if (archive.has('xl/styles.xml')) {
    const custom = new Map<number, boolean>()
    let inFonts = false
    let inFills = false
    let inCellXfs = false
    let font: FontStyle | undefined
    let fill: { color?: string } | undefined
    scanXml(await archive.text('xl/styles.xml'), {
      open: (name, attributes) => {
        if (name === 'numFmt' && attributes.numFmtId !== undefined) {
          custom.set(Number(attributes.numFmtId), isDateFormat(attributes.formatCode ?? ''))
          formats.set(Number(attributes.numFmtId), attributes.formatCode ?? '')
        } else if (name === 'fonts') inFonts = true
        else if (name === 'font' && inFonts) {
          font = { bold: false, italic: false }
          fonts.push(font)
        } else if (name === 'b' && font !== undefined) font.bold = isOn(attributes.val)
        else if (name === 'i' && font !== undefined) font.italic = isOn(attributes.val)
        else if (name === 'color' && font !== undefined && attributes.rgb !== undefined) font.color = attributes.rgb
        else if (name === 'fills') inFills = true
        else if (name === 'fill' && inFills) {
          fill = {}
          fills.push(fill)
        } else if (name === 'fgColor' && fill !== undefined && attributes.rgb !== undefined) fill.color = attributes.rgb
        else if (name === 'cellXfs') inCellXfs = true
        else if (name === 'xf' && inCellXfs) {
          const id = Number(attributes.numFmtId ?? 0)
          xfs.push({ numFmtId: id, fontId: Number(attributes.fontId ?? 0), fillId: Number(attributes.fillId ?? 0) })
          dateStyles.push(BUILTIN_DATE_FORMATS.has(id) || custom.get(id) === true)
        }
      },
      close: (name) => {
        if (name === 'cellXfs') inCellXfs = false
        else if (name === 'fonts') inFonts = false
        else if (name === 'font') font = undefined
        else if (name === 'fills') inFills = false
        else if (name === 'fill') fill = undefined
      },
      text: () => undefined,
    })
  }

  const shared: string[] = []
  const sharedPath = archive.has('xl/sharedStrings.xml') ? 'xl/sharedStrings.xml' : archive.has('xl/SharedStrings.xml') ? 'xl/SharedStrings.xml' : undefined
  if (sharedPath !== undefined) {
    let inItem = false
    let inText = false
    let phonetic = 0
    let current = ''
    let bytes = 0
    const scanner = new XmlScanner({
      open: (name) => {
        if (name === 'si') {
          inItem = true
          current = ''
        } else if (name === 'rPh') phonetic++
        else if (name === 't' && inItem && phonetic === 0) inText = true
      },
      close: (name) => {
        if (name === 't') inText = false
        else if (name === 'rPh') phonetic--
        else if (name === 'si') {
          bytes += current.length * 2
          if (bytes > limits.sharedStringBytes) throw overLimit('sharedStringBytes', `The shared strings pass ${limits.sharedStringBytes} bytes.`, messages)
          shared.push(current)
          inItem = false
        }
      },
      text: (text) => {
        if (inText) current += text
      },
    })
    const decoder = new TextDecoder()
    for await (const chunk of archive.stream(sharedPath)) scanner.write(decoder.decode(chunk, { stream: true }))
    scanner.write(decoder.decode())
    scanner.end()
  }
  return { sheets, date1904, dateStyles, shared, styles: { formats, fonts, fills, xfs } }
}

export interface OpenedWorkbook extends AsyncDisposable {
  readonly sheets: readonly SheetInfo[]
  /** Rows of one sheet, streamed. */
  rows(sheet?: string | number, options?: Omit<ReadOptions, 'sheets' | 'sheetAny' | 'limits'>): AsyncGenerator<SheetRow>
  close(): Promise<void>
}

/** Opens a workbook file and reads its catalog (sheet list, styles, shared strings). */
export async function openWorkbook(path: string, options: Pick<ReadOptions, 'limits' | 'messages'> = {}): Promise<OpenedWorkbook> {
  const { archive, catalog, choose, limits } = await openCatalog(path, options)
  const close = (): Promise<void> => archive.close()
  return {
    sheets: catalog.sheets.map(({ name, index, state }) => ({ name, index, state })),
    rows: (sheet, rowOptions = {}) => sheetRows(archive, catalog, choose(sheet), { ...rowOptions, limits, messages: options.messages }),
    close,
    [Symbol.asyncDispose]: close,
  }
}

/** The archive, its catalog and the sheet chooser, shared by `openWorkbook` and `readCellStyles`. */
async function openCatalog(path: string, options: Pick<ReadOptions, 'limits' | 'messages'>) {
  const limits = options.limits ?? {}
  const messages = options.messages
  let archive: ZipArchive
  try {
    archive = await ZipArchive.open(path, limits)
  } catch (error) {
    throw wrap(error, messages)
  }
  let catalog: Catalog
  try {
    catalog = await readCatalog(archive, { sharedStringBytes: limits.sharedStringBytes ?? 256 * 1024 * 1024 }, messages)
  } catch (error) {
    await archive.close()
    throw wrap(error, messages)
  }
  const choose = (wanted: string | number | undefined): (SheetInfo & { path: string }) => {
    if (catalog.sheets.length === 0) throw notWorkbook('no-sheets', 'The workbook has no sheets.', {}, messages)
    if (wanted === undefined) return catalog.sheets[0]!
    const found = typeof wanted === 'number' ? catalog.sheets[wanted] : catalog.sheets.find((sheet) => sheet.name.trim().toLowerCase() === wanted.trim().toLowerCase())
    if (found === undefined) {
      throw notWorkbook(
        'no-such-sheet',
        `The workbook has no sheet ${typeof wanted === 'number' ? `at index ${wanted}` : `named "${wanted}"`}. Sheets: ${catalog.sheets.map((sheet) => sheet.name).join(', ')}.`,
        { sheet: wanted, sheets: catalog.sheets.map((sheet) => sheet.name) },
        messages,
      )
    }
    return found
  }
  return { archive, catalog, choose, limits }
}

async function* sheetRows(archive: ZipArchive, catalog: Catalog, sheet: SheetInfo & { path: string }, options: Omit<ReadOptions, 'sheets'>): AsyncGenerator<SheetRow> {
  const messages = options.messages
  if (!archive.has(sheet.path)) throw notWorkbook('no-data-part', `The sheet "${sheet.name}" has no data part (${sheet.path}).`, { sheet: sheet.name, part: sheet.path }, messages)
  const php = options.values === 'php'
  const skipEmpty = options.skipEmptyRows !== false
  const maxRows = options.limits?.rows ?? Number.POSITIVE_INFINITY
  const headerMode = options.headers ?? 'none'

  const ready: SheetRow[] = []
  let keys: string[] | undefined
  let rowNumber = 0
  let nextRow = 1
  let cells: ReadValue[] = []
  let cell: { column: number; type: string; style: number; value: string; inline: string; inValue: boolean; inInline: boolean } | undefined
  let produced = 0

  const convert = (raw: { type: string; style: number; value: string; inline: string }): ReadValue => {
    switch (raw.type) {
      case 's': {
        const text = catalog.shared[Number(raw.value)]
        return text ?? null
      }
      case 'inlineStr':
        return raw.inline
      case 'str':
        return raw.value === '' ? null : raw.value
      case 'b':
        return php ? (raw.value === '1' ? '1' : '0') : raw.value === '1'
      case 'e':
        return raw.value === '' ? null : raw.value
    }
    if (raw.value === '') return null
    const number = Number(raw.value)
    if (Number.isNaN(number)) return raw.value
    if (catalog.dateStyles[raw.style] === true) {
      const date = serialToDate(number, catalog.date1904)
      if (date !== undefined) return php ? phpDate(date) : date
    }
    return php ? phpNumber(number) : number
  }

  const finishRow = (): void => {
    const values = cells
    cells = []
    if (skipEmpty && !values.some((value) => value !== null && !(typeof value === 'string' && value.trim() === ''))) return
    if (headerMode !== 'none' && keys === undefined) {
      keys = headerKeys(values, headerMode)
      options.onHeader?.({ sheet: sheet.name, keys, labels: values.map((text) => (text === null ? '' : text instanceof Date ? phpDate(text) : String(text))) })
      return
    }
    produced++
    if (produced > maxRows) throw overLimit('rows', `The sheet "${sheet.name}" has more than ${maxRows} rows.`, messages)
    if (keys === undefined) {
      ready.push({ sheet: sheet.name, row: rowNumber, values })
      return
    }
    const record: Record<string, ReadValue> = {}
    keys.forEach((key, index) => {
      record[key] = values[index] ?? null
    })
    // Cells past the header keep their position as `col_N`, unless the caller wants the header's keys only.
    if (options.extraCells !== 'drop') {
      for (let index = keys.length; index < values.length; index++) if (values[index] !== null && values[index] !== undefined) record[`col_${index + 1}`] = values[index]!
    }
    ready.push({ sheet: sheet.name, row: rowNumber, values: record })
  }

  const scanner = new XmlScanner({
    open: (name, attributes) => {
      if (name === 'row') {
        rowNumber = attributes.r === undefined ? nextRow : Number(attributes.r)
        nextRow = rowNumber + 1
        cells = []
      } else if (name === 'c') {
        cell = { column: attributes.r === undefined ? cells.length : columnIndex(attributes.r), type: attributes.t ?? 'n', style: Number(attributes.s ?? 0), value: '', inline: '', inValue: false, inInline: false }
      } else if (cell !== undefined) {
        if (name === 'v') cell.inValue = true
        else if (name === 't' && cell.type === 'inlineStr') cell.inInline = true
      }
    },
    close: (name) => {
      if (name === 'v' && cell !== undefined) cell.inValue = false
      else if (name === 't' && cell !== undefined) cell.inInline = false
      else if (name === 'c' && cell !== undefined) {
        while (cells.length < cell.column) cells.push(null)
        cells[cell.column] = convert(cell)
        cell = undefined
      } else if (name === 'row') finishRow()
    },
    text: (text) => {
      if (cell === undefined) return
      if (cell.inValue) cell.value += text
      else if (cell.inInline) cell.inline += text
    },
  })

  const decoder = new TextDecoder()
  try {
    for await (const chunk of archive.stream(sheet.path)) {
      if (options.signal?.aborted === true) throw new FactoriaError('FCT_E133', 'The workbook read was cancelled.', { cause: options.signal.reason })
      scanner.write(decoder.decode(chunk, { stream: true }))
      while (ready.length > 0) yield ready.shift()!
    }
    scanner.write(decoder.decode())
    scanner.end()
    while (ready.length > 0) yield ready.shift()!
  } catch (error) {
    throw wrap(error, messages)
  }
  if (headerMode !== 'none' && keys === undefined) throw notWorkbook('no-header-row', `The sheet "${sheet.name}" has no header row.`, { sheet: sheet.name }, messages)
}

/** Built-in number formats (ECMA-376 §18.8.30) that tests and reports meet most often. Other ids stay `builtin:<id>`. */
const BUILTIN_FORMATS: Readonly<Record<number, string>> = {
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  14: 'mm-dd-yy',
  22: 'm/d/yy h:mm',
  49: '@',
}

/** A cell's resolved style, for tests: only the parts the file sets. */
export interface CellStyleInfo {
  /** The cell's `A1` reference. */
  readonly ref: string
  /** The number format code; a built-in id without a known code is `builtin:<id>`. */
  readonly numFmt?: string
  readonly bold?: boolean
  readonly italic?: boolean
  /** Solid fill colour, ARGB (`FFRRGGBB`). */
  readonly fill?: string
  /** Font colour, ARGB (`FFRRGGBB`). */
  readonly color?: string
}

export interface ReadCellStylesOptions {
  /** The sheet to read, by name (case-insensitive) or zero-based index. Default: the first. */
  readonly sheet?: string | number
  readonly limits?: ReadLimits
}

/**
 * Reads the style of each non-empty cell of one sheet: number format, bold, italic, fill and font colour, from
 * `xl/styles.xml` and the sheet's `s` attributes. Read-only, with the same ZIP limits as `readWorkbook`. Meant for
 * tests that check what a written workbook looks like; the rows themselves come from `readWorkbook`.
 */
export async function readCellStyles(path: string, options: ReadCellStylesOptions = {}): Promise<CellStyleInfo[]> {
  const { archive, catalog, choose } = await openCatalog(path, { limits: options.limits })
  try {
    const sheet = choose(options.sheet)
    if (!archive.has(sheet.path)) throw notWorkbook('no-data-part', `The sheet "${sheet.name}" has no data part (${sheet.path}).`, { sheet: sheet.name, part: sheet.path })
    const refs: { ref: string; style: number }[] = []
    let cell: { ref: string; style: number; value: boolean } | undefined
    const scanner = new XmlScanner({
      open: (name, attributes) => {
        if (name === 'c') {
          cell = { ref: attributes.r ?? '', style: Number(attributes.s ?? 0), value: false }
        } else if ((name === 'v' || name === 'is') && cell !== undefined) cell.value = true
      },
      close: (name) => {
        if (name === 'c' && cell !== undefined) {
          if (cell.value) refs.push({ ref: cell.ref, style: cell.style })
          cell = undefined
        }
      },
      text: () => undefined,
    })
    const decoder = new TextDecoder()
    try {
      for await (const chunk of archive.stream(sheet.path)) scanner.write(decoder.decode(chunk, { stream: true }))
      scanner.write(decoder.decode())
      scanner.end()
    } catch (error) {
      throw wrap(error)
    }
    return refs.map(({ ref, style }) => resolveStyle(ref, style, catalog.styles))
  } finally {
    await archive.close()
  }
}

/** The style of one `xf`: its number format, font and fill, with the defaults left out. */
function resolveStyle(ref: string, index: number, book: StyleBook): CellStyleInfo {
  const xf = book.xfs[index] ?? book.xfs[0]
  const info: { ref: string; numFmt?: string; bold?: boolean; italic?: boolean; fill?: string; color?: string } = { ref }
  if (xf === undefined) return info
  // Format 0 is `General`, the default, so it is left out like every other default.
  if (xf.numFmtId !== 0) info.numFmt = book.formats.get(xf.numFmtId) ?? BUILTIN_FORMATS[xf.numFmtId] ?? `builtin:${xf.numFmtId}`
  const font = book.fonts[xf.fontId]
  if (font !== undefined) {
    if (font.bold) info.bold = true
    if (font.italic) info.italic = true
    if (font.color !== undefined) info.color = font.color
  }
  const fill = book.fills[xf.fillId]
  if (fill?.color !== undefined) info.fill = fill.color
  return info
}

/**
 * Reads the rows of the chosen sheets of an XLSX file as a stream, then closes the file. A row yields as
 * soon as its closing tag is read, so a sheet of a million rows never sits in memory.
 */
export async function* readWorkbook(path: string, options: ReadOptions = {}): AsyncGenerator<SheetRow> {
  const messages = options.messages
  if (options.sheets !== undefined && options.sheetAny !== undefined) throw notWorkbook('sheets-and-sheet-any', 'Give either sheets or sheetAny, not both.', {}, messages)
  const workbook = await openWorkbook(path, { limits: options.limits, messages })
  try {
    if (options.sheetAny !== undefined && options.sheetAny.length > 0) {
      const matches = (sheet: SheetInfo, wanted: string | number): boolean =>
        typeof wanted === 'number' ? sheet.index === wanted : sheet.name.trim().toLowerCase() === wanted.trim().toLowerCase()
      const found = options.sheetAny.find((wanted) => workbook.sheets.some((sheet) => matches(sheet, wanted)))
      if (found === undefined) {
        const named = options.sheetAny.map((wanted) => (typeof wanted === 'number' ? `index ${wanted}` : `"${wanted}"`)).join(', ')
        throw notWorkbook('no-candidate-sheet', `The workbook has none of the sheets ${named}. Sheets: ${workbook.sheets.map((sheet) => sheet.name).join(', ')}.`, { sheetAny: [...options.sheetAny], sheets: workbook.sheets.map((sheet) => sheet.name) }, messages)
      }
      yield* workbook.rows(found, options)
      return
    }
    const wanted = options.sheets === undefined || options.sheets.length === 0 ? [undefined] : options.sheets
    for (const sheet of wanted) yield* workbook.rows(sheet, options)
  } finally {
    await workbook.close()
  }
}

export interface PreviewOptions {
  /** Maximum number of sheets to preview. Default 10. */
  readonly maxSheets?: number
  /** Maximum number of rows per sheet to read. Default 20. */
  readonly maxRows?: number
  /** Maximum characters kept per cell string, counted in Unicode code points (an emoji is one); longer values are sliced. Default 200. */
  readonly maxCellChars?: number
  /** How a boolean cell is written: `'lower'` gives `true`/`false` (default), `'upper'` gives `TRUE`/`FALSE`. */
  readonly booleanCase?: 'lower' | 'upper'
  /** ZIP and reader limits passed to the workbook reader. */
  readonly limits?: ReadLimits
}

export interface PreviewSheet {
  /** Sheet name as written in the workbook. */
  readonly name: string
  /** First `maxRows` non-empty rows, with each cell formatted as a bounded string. */
  readonly rows: string[][]
  /** True when the sheet contained more rows than `maxRows`. */
  readonly truncated: boolean
}

export interface WorkbookPreview {
  /** Previewed sheets, up to `maxSheets`, in workbook order. */
  readonly sheets: PreviewSheet[]
  /** Sheets in the whole workbook, including those not previewed. */
  readonly sheetCount: number
}

const previewBound = (value: number | undefined, fallback: number): number =>
  value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.floor(value))

/** Keeps at most `maxCellChars` code points; a string of at most that many UTF-16 units is kept whole without splitting it. */
const truncateCodePoints = (text: string, maxCellChars: number): string => (text.length <= maxCellChars ? text : Array.from(text).slice(0, maxCellChars).join(''))

const previewCell = (value: ReadValue, maxCellChars: number, booleanCase: 'lower' | 'upper'): string => {
  if (value === null) return ''
  if (value instanceof Date) return truncateCodePoints(phpDate(value), maxCellChars)
  if (typeof value === 'boolean' && booleanCase === 'upper') return value ? 'TRUE' : 'FALSE'
  return truncateCodePoints(String(value), maxCellChars)
}

/**
 * Bounded preview of an XLSX workbook: reads at most `maxSheets` sheets (default 10), `maxRows` rows per sheet
 * (default 20), and `maxCellChars` characters per cell (default 200) as strings. Built on the streaming workbook
 * reader, so media and drawing parts are never opened.
 */
export async function previewWorkbook(path: string, options: PreviewOptions = {}): Promise<WorkbookPreview> {
  const maxSheets = previewBound(options.maxSheets, 10)
  const maxRows = previewBound(options.maxRows, 20)
  const maxCellChars = previewBound(options.maxCellChars, 200)
  const booleanCase = options.booleanCase === 'upper' ? 'upper' : 'lower'
  const workbook = await openWorkbook(path, options.limits === undefined ? {} : { limits: options.limits })
  try {
    const sheets: PreviewSheet[] = []
    for (const info of workbook.sheets.slice(0, maxSheets)) {
      const rows: string[][] = []
      let truncated = false
      for await (const row of workbook.rows(info.index)) {
        if (rows.length >= maxRows) {
          truncated = true
          break
        }
        const cells = row.values as readonly ReadValue[]
        rows.push(cells.map((cell) => previewCell(cell, maxCellChars, booleanCase)))
      }
      sheets.push({ name: info.name, rows, truncated })
    }
    return { sheets, sheetCount: workbook.sheets.length }
  } finally {
    await workbook.close()
  }
}

export { DEFAULT_LIMITS }
