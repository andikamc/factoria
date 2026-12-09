/**
 * The streaming workbook writer.
 *
 * Every operation (a row, a new sheet, close) runs on one serial chain, so the single ZIP stream never sees
 * two writers at once even when a caller forgets an `await`. Each sheet is one ZIP entry, opened when its
 * first byte is ready and closed when the next sheet starts or the workbook closes. Row XML is buffered
 * into 256 KiB chunks; `addRow()` resolves after its chunk (when one was due) has drained to the output.
 */
import { createWriteStream } from '@factoria-js/support/fs'
import { mkdtemp, rm, unlink } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import { FactoriaError } from '@factoria-js/core'
import type { Disk } from '@factoria-js/storage'
import { escapeAttribute, escapeText, sheetName } from '../xml/escape.ts'
import { ZipWriter } from '../zip/writer.ts'
import type { EntrySink } from '../zip/writer.ts'
import { pictureRowHeight } from './picture-info.ts'
import type { PictureOptions, PictureResult, PictureValue } from './picture-types.ts'
import { createPictureRegistry } from './pictures.ts'
import type { PictureRegistry } from './pictures.ts'
import { createStyleTable, normalizeArgb, validateStyleColors } from './styles.ts'
import type { CellStyle } from './styles.ts'
import { cellXml, columnLetter, dateKindOf, isHyperlinkFormula, numberText, typedText } from './values.ts'
import type { CellValue, DateKind, SerialOptions } from './values.ts'

export const MAX_ROWS = 1_048_576
export const MAX_COLUMNS = 16_384
export const MAX_MERGES = 10_000
/** Most rows in a sheet's `headerRows`. */
const MAX_HEADER_ROWS = 100
/** Excel's largest row height, in points. */
const MAX_ROW_HEIGHT = 409
const CHUNK_CHARS = 256 * 1024
const AUTO_WIDTH_SAMPLE = 100
const AUTO_WIDTH_MIN = 8
const AUTO_WIDTH_MAX = 80
const AUTO_WIDTH_PADDING = 2
/** Excel's largest column width, in characters. */
const EXCEL_MAX_WIDTH = 255
/** `paperSize` ids of ST_PaperSize. */
const PAPER_SIZE = { letter: 1, legal: 5, a3: 8, a4: 9 } as const
const DATE_FORMAT = 'yyyy-mm-dd'
const DATETIME_FORMAT = 'yyyy-mm-dd hh:mm:ss'

export interface ColumnDefinition {
  /** Row key this column reads when a row is an object. */
  readonly key?: string
  /** Header text; when any column has one, a header row is written (and repeated on continuation sheets). */
  readonly header?: string
  /**
   * Width in characters, or `'auto'`: an estimate from the header and the first 100 rows, which are held
   * back until then. It is an approximation, as in every streaming writer: later rows are not measured.
   */
  readonly width?: number | 'auto'
  readonly hidden?: boolean
  readonly style?: CellStyle
  /** This column's header cell, over the sheet's `headerStyle` (for example a fill colour per column). */
  readonly headerStyle?: CellStyle
  readonly outlineLevel?: number
  /**
   * Style of each data cell of this column, decided by its value (the plain value, for a StyledCell its `value`)
   * and by the row as given to `addRow`. It is called for every data row, empty cells included. It sits over the
   * column and row styles, and under the cell's own style. Returning `undefined` adds nothing.
   */
  readonly cellStyle?: (value: CellValue, row: RowValues) => CellStyle | undefined
  /**
   * Writes a string value of this column as the typed value it names: `'number'` for a plain decimal (not one with
   * leading zeros or over 15 significant digits), `'date'` for `YYYY-MM-DD`, `'datetime'` for `YYYY-MM-DD HH:mm:ss`
   * (or with `T`, optional fraction), or `'auto'` (tries `'number'`, then `'date'`, then `'datetime'`). A string that
   * does not parse, and every other value, stays as it is. `'text'` keeps every string of this column as written,
   * even when the sheet's `as` converts the others. Without this option the sheet's `as` applies. Header cells are never typed.
   */
  readonly as?: 'number' | 'date' | 'datetime' | 'auto' | 'text'
}

export interface WorksheetOptions {
  readonly columns?: readonly ColumnDefinition[]
  /**
   * Default `as` for every data column that does not set its own: the string values of the sheet are typed as
   * named (see `ColumnDefinition.as`). A column's `as` always wins, and `'text'` on a column keeps its strings as text.
   * Header cells are never typed. Default: none, so strings stay text.
   */
  readonly as?: 'number' | 'date' | 'datetime' | 'auto'
  /** Style of the header row. Default: bold. */
  readonly headerStyle?: CellStyle
  readonly freeze?: { readonly rows?: number; readonly columns?: number }
  /** `true` filters the used range; a string is an explicit range such as `A1:D1`. */
  readonly autoFilter?: boolean | string
  /** Past the row limit: continue on `Name (2)` with the header repeated (default), or throw FCT_E136. */
  readonly maxRows?: 'split' | 'error'
  /** Rows per sheet, header included. Default and maximum 1 048 576 (Excel's limit); lower it in tests. */
  readonly rowLimit?: number
  /**
   * Rows written above the column header row, at the top of every part (the first sheet and each `Name (2)`, …).
   * A cell takes the column's header style (`headerStyle`, then the column's `headerStyle`), then its own
   * `StyledCell` style. Header rows are not data rows: they are not counted in `rows`, progress or the result.
   * `as` and `cellStyle` do not apply to them. At most 100 rows.
   */
  readonly headerRows?: readonly (readonly RowCell[])[]
  /** Merged ranges inside the header block (rows 1 to the header row count, `headerRows` and the column header row). Written on every part. */
  readonly headerMerges?: readonly string[]
  /** Height in points of every header-block row (`headerRows` and the column header row). Above 0 and at most 409. */
  readonly headerHeight?: number
  readonly state?: 'visible' | 'hidden' | 'veryHidden'
  /** `#RRGGBB` or `AARRGGBB`. */
  readonly tabColor?: string
  readonly showGridLines?: boolean
  readonly defaultRowHeight?: number
  readonly defaultColumnWidth?: number
  /**
   * For columns with `width: 'auto'`: how many rows are sampled (default 100), and the width bounds in characters
   * (default 8 to 80). `max` may not exceed 255, Excel's column width limit. The width is `ceil(length × 1.1) + padding`
   * (padding default 2), clamped to the bounds.
   */
  readonly autoWidth?: { readonly sample?: number; readonly min?: number; readonly max?: number; readonly padding?: number }
  /** Page setup for printing. Without it the sheet has no `pageSetup`, as before. */
  readonly print?: PrintOptions
}

export interface PrintOptions {
  readonly orientation?: 'portrait' | 'landscape'
  readonly paperSize?: 'a4' | 'letter' | 'legal' | 'a3'
  /** Pages across. With `fitToWidth` or `fitToHeight` set, the sheet is scaled to fit. */
  readonly fitToWidth?: number
  /** Pages down; `0` means as many as needed. `fitToWidth: 1, fitToHeight: 1` fits one page. */
  readonly fitToHeight?: number
  /** Margins in inches. Each one not given keeps the default. */
  readonly margins?: { readonly left?: number; readonly right?: number; readonly top?: number; readonly bottom?: number; readonly header?: number; readonly footer?: number }
  /** Repeats the header row (row 1) at the top of every printed page, through a defined name. */
  readonly repeatHeader?: boolean
  /** Prints the gridlines. */
  readonly gridLines?: boolean
  /** Centres the data horizontally on the page. */
  readonly center?: boolean
}

export interface RowOptions {
  /** Applied to every cell of the row, over the column style. */
  readonly style?: CellStyle
  /** Row height in points. */
  readonly height?: number
  readonly hidden?: boolean
  readonly outlineLevel?: number
}

/** A cell with its own style, over the row and column styles: `{ value: 12, style: { font: { bold: true } } }`. */
export interface StyledCell {
  readonly value: CellValue
  readonly style: CellStyle
}

export type RowCell = CellValue | StyledCell
export type RowValues = readonly RowCell[] | Readonly<Record<string, RowCell>>

export interface WriteProgress {
  readonly sheet: string
  readonly rows: number
  readonly bytes: number
}

export interface DocumentProperties {
  readonly creator?: string
  readonly title?: string
  readonly subject?: string
  readonly company?: string
  readonly created?: Date
  readonly modified?: Date
}

export interface WorkbookOptions {
  /** Zone in which `Date`, `Instant` values are shown. Default `UTC`: never the server's zone. */
  readonly timezone?: string
  /** Excel's 1904 date system. Default false. */
  readonly date1904?: boolean
  /** Aborting stops at the next row with FCT_E133; the partial output is removed. */
  readonly signal?: AbortSignal
  readonly properties?: DocumentProperties
  /** Deflate level 0–9. Default 6. */
  readonly compressionLevel?: number
  /** Called every `progressEvery` data rows (default 10 000) and once more at close. */
  readonly onProgress?: (progress: WriteProgress) => void | Promise<void>
  readonly progressEvery?: number
  /** Ask Excel to recalculate every formula on open. Default true. */
  readonly fullCalcOnLoad?: boolean
  /**
   * What replaces a character Excel forbids in a sheet name (`[]:*?/\`). Default `-`; a space keeps the
   * names an older writer produced (`Stok: Nov/2026` → `Stok  Nov 2026`).
   */
  readonly sheetNameReplacement?: string
  /** Limits for picture cells (`{ picture, link, text }`): how many, how many bytes, and where they wait on disk. */
  readonly pictures?: PictureOptions
  /** Style applied to link cells (`{ text, hyperlink }` and picture cells with `link`). Default: none. */
  readonly linkStyle?: CellStyle
}

export interface WriteResult {
  readonly sheets: readonly { readonly name: string; readonly rows: number }[]
  /** Data rows across all sheets (header rows excluded). */
  readonly rows: number
  /** Bytes of the finished file. */
  readonly bytes: number
  /** What happened to the pictures. Present when at least one picture cell was written. */
  readonly pictures?: PictureResult
}

export interface Worksheet {
  /** The name Excel shows: cleaned, unique and at most 31 characters. Continuation sheets add ` (2)`, …. */
  readonly name: string
  /** Data rows written to this worksheet and its continuations. */
  readonly rows: number
  /** Appends one row. Resolves when it is buffered or written; a later failure also rejects the next call. */
  addRow(values: RowValues, options?: RowOptions | CellStyle): Promise<void>
  /**
   * A merged range such as `A1:C1`, written when the sheet ends and on every part. Refused when it is not a range
   * inside the sheet (past XFD or row 1 048 576), starts after it ends, or overlaps another merge. `A1:A1` is allowed.
   * At most 10 000 per sheet.
   */
  mergeCells(range: string): void
  /** Ends the sheet. Called for you by the next `addWorksheet()` and by `close()`. */
  end(): Promise<void>
}

export interface Workbook {
  addWorksheet(name: string, options?: WorksheetOptions): Worksheet
  /** Ends the last sheet, writes the workbook parts and the ZIP directory, and finishes the output. */
  close(): Promise<WriteResult>
}

/** A file path, a stream, or a disk key (written to a temporary file, then uploaded with `putFile`). */
export type WorkbookTarget = string | Writable | { readonly disk: Disk; readonly key: string }

const limitError = (message: string, meta: Record<string, unknown>): FactoriaError => new FactoriaError('FCT_E136', message, { meta })

const RANGE = /^\$?[A-Z]{1,3}\$?[1-9]\d{0,6}(:\$?[A-Z]{1,3}\$?[1-9]\d{0,6})?$/

/** A merged range as its rectangle, one-based and inclusive. */
interface MergeBox {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** A cell reference as its column (A = 1) and row, refused when it is past the sheet's last column or row. */
const cellAt = (reference: string, range: string): { readonly column: number; readonly row: number } => {
  const match = /^([A-Z]+)(\d+)$/.exec(reference)!
  const column = [...match[1]!].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0)
  const row = Number(match[2])
  if (column > MAX_COLUMNS || row < 1 || row > MAX_ROWS) throw limitError(`"${range}" is outside the sheet: columns end at XFD and rows at ${MAX_ROWS}.`, { range })
  return { column, row }
}

/** The rectangle of a merged range, after the checks every merge gets: a cell range inside the sheet, starting before it ends. */
const mergeBox = (range: string): MergeBox => {
  if (!RANGE.test(range)) throw limitError(`"${range}" is not a cell range such as A1:C1.`, { range })
  const [start, end = start] = range.replace(/\$/g, '').split(':') as [string, string?]
  const from = cellAt(start, range)
  const to = cellAt(end, range)
  if (from.column > to.column || from.row > to.row) throw limitError(`"${range}" starts after it ends.`, { range })
  return { left: from.column, top: from.row, right: to.column, bottom: to.row }
}

const overlaps = (a: MergeBox, b: MergeBox): boolean => a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom

const isStyledCell = (cell: RowCell): cell is StyledCell =>
  typeof cell === 'object' && cell !== null && !(cell instanceof Date) && 'value' in cell && 'style' in cell && Object.keys(cell).length === 2

const isRowOptions = (value: RowOptions | CellStyle): value is RowOptions => 'style' in value || 'height' in value || 'hidden' in value || 'outlineLevel' in value

const isPictureValue = (value: CellValue): value is PictureValue => typeof value === 'object' && value !== null && 'picture' in value

/** A picture promise that rejects before its row is written must not become an unhandled rejection. */
const guardPictures = (values: RowValues): void => {
  const cells = Array.isArray(values) ? (values as readonly RowCell[]) : Object.values(values as Readonly<Record<string, RowCell>>)
  for (const cell of cells) {
    if (typeof cell !== 'object' || cell === null) continue
    const value = isStyledCell(cell) ? cell.value : cell
    if (isPictureValue(value) && value.picture instanceof Promise) value.picture.catch(() => undefined)
  }
}

/** Characters a value roughly takes when shown, for `'auto'` widths. */
function displayLength(value: CellValue): number {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return Math.max(...value.split('\n').map((line) => line.length))
  if (typeof value === 'number') return numberText(value).length
  if (typeof value === 'bigint') return value.toString().length
  if (typeof value === 'boolean') return 5
  const kind = dateKindOf(value)
  if (kind === 'date') return DATE_FORMAT.length
  if (kind === 'datetime') return DATETIME_FORMAT.length
  if (typeof value === 'object' && 'picture' in value) return (value.text ?? value.link ?? '').length
  if (typeof value === 'object' && 'text' in value) return value.text.length
  return 10
}

const mergeStyles = (...styles: readonly (CellStyle | undefined)[]): CellStyle | undefined => {
  let merged: Record<string, unknown> | undefined
  for (const style of styles) {
    if (style === undefined) continue
    merged = { ...merged, ...style }
  }
  return merged as CellStyle | undefined
}

/** A header-block cell: the sheet's header style, then the column's `headerStyle`, then the cell's own style on top. */
const headerCell = (cell: RowCell, column: ColumnDefinition | undefined, headerStyle: CellStyle): RowCell => {
  const own = isStyledCell(cell) ? cell : undefined
  return { value: own === undefined ? (cell as CellValue) : own.value, style: mergeStyles(headerStyle, column?.headerStyle, own?.style)! }
}

/** W3CDTF without milliseconds, as Office writes it. */
const iso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z')

const isLinkCell = (value: CellValue): boolean => {
  if (typeof value !== 'object' || value === null) return false
  if ('hyperlink' in value) return isHyperlinkFormula(value)
  if ('picture' in value && value.link !== undefined) return isHyperlinkFormula({ text: value.text ?? value.link, hyperlink: value.link })
  return false
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const NS_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships'

interface PartRecord {
  readonly name: string
  readonly state: 'visible' | 'hidden' | 'veryHidden'
  rows: number
}

export function createWorkbook(target: WorkbookTarget, options: WorkbookOptions = {}): Workbook {
  const serial: SerialOptions = { timezone: options.timezone ?? 'UTC', date1904: options.date1904 === true }
  const styles = createStyleTable()
  const linkStyle = options.linkStyle
  if (linkStyle !== undefined) validateStyleColors(linkStyle, 'linkStyle')
  const level = options.compressionLevel ?? 6
  const nameReplacement = options.sheetNameReplacement ?? '-'
  if (/[[\]:*?/\\]/.test(nameReplacement)) throw new FactoriaError('FCT_E136', `sheetNameReplacement cannot itself be a character Excel forbids in sheet names.`, { meta: { sheetNameReplacement: nameReplacement } })
  const progressEvery = Math.max(1, options.progressEvery ?? 10_000)
  const taken = new Set<string>()
  const parts: PartRecord[] = []
  /** `_xlnm.Print_Titles` defined names, one per sheet that repeats its header row. */
  const titles: string[] = []
  let zip: ZipWriter | undefined
  let temporaryDirectory: string | undefined
  let outputPath: string | undefined
  let chain: Promise<unknown> = Promise.resolve()
  let failure: unknown
  let closed = false
  let totalRows = 0
  let current: SheetWriter | undefined
  let pictures: PictureRegistry | undefined

  // Validate the zone once, up front: a typo must fail at createWorkbook, not at row 400 000.
  if (serial.timezone !== 'UTC') {
    try {
      Intl.DateTimeFormat('en-US', { timeZone: serial.timezone }).resolvedOptions()
    } catch {
      throw new FactoriaError('FCT_E136', `Unknown time zone "${serial.timezone}".`, { meta: { timezone: serial.timezone } })
    }
  }

  const checkSignal = (): void => {
    if (options.signal?.aborted === true) {
      throw new FactoriaError('FCT_E133', 'The workbook write was cancelled.', { cause: options.signal.reason })
    }
  }

  const output = async (): Promise<ZipWriter> => {
    if (zip !== undefined) return zip
    let stream: Writable
    if (typeof target === 'string') {
      outputPath = target
      stream = createWriteStream(target)
    } else if ('write' in target && typeof target.write === 'function') {
      stream = target
    } else {
      temporaryDirectory = await mkdtemp(join(tmpdir(), 'fct-workbook-'))
      outputPath = join(temporaryDirectory, 'workbook.xlsx')
      stream = createWriteStream(outputPath)
    }
    zip = new ZipWriter(stream)
    return zip
  }

  /** Runs `work` after every earlier operation; once one fails, every later one rejects with that failure. */
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(async () => {
      if (failure !== undefined) throw failure
      try {
        return await work()
      } catch (error) {
        if (failure === undefined) {
          failure = error
          // The first failure removes the partial output at once, so a caller that stops after a rejected
          // addRow() (and never calls close()) does not leave half a workbook behind.
          await discard(error)
        }
        throw error
      }
    })
    chain = run.catch(() => undefined)
    return run
  }

  /** Drops everything written so far: the stream is destroyed and a file or temporary file is removed. */
  let discarded = false
  const discard = async (reason: unknown): Promise<void> => {
    if (discarded) return
    discarded = true
    zip?.abort(reason)
    // A stream target belongs to the caller: it is destroyed, but nothing on disk is ours to delete.
    if (outputPath !== undefined) await unlink(outputPath).catch(() => undefined)
    if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true })
    await pictures?.dispose()
  }

  class SheetWriter implements Worksheet {
    readonly #baseName: string
    readonly #options: WorksheetOptions
    readonly #columns: readonly ColumnDefinition[]
    readonly #hasHeader: boolean
    readonly #rowLimit: number
    readonly #headerStyle: CellStyle
    readonly #merges: string[] = []
    /** The rectangles of `#merges`, in the same order, for the overlap checks. */
    readonly #mergeBoxes: MergeBox[] = []
    /** The `headerRows` option, with each cell's header style applied once the sheet's header style is known. */
    #headerRows: readonly (readonly RowCell[])[]
    /** Rows of the header block per part: `headerRows` plus the column header row when there is one. */
    readonly #headerCount: number
    readonly #headerHeight: number | undefined
    readonly #headerMerges: readonly { readonly range: string; readonly box: MergeBox }[]
    /** Style index per column, cached by date kind: the common path does no style lookup at all. */
    readonly #columnStyles = new Map<string, number>()
    #name: string
    #sink: EntrySink | undefined
    #buffer: string[] = []
    #bufferedChars = 0
    #rowInPart = 0
    #maxColumn = 0
    #dataRows = 0
    #part = 1
    #partIndex = 0
    #ended = false
    #widths: number[] | undefined
    #held: { values: RowValues; options: RowOptions | undefined }[] | undefined
    readonly #autoSample: number
    readonly #autoMin: number
    readonly #autoMax: number
    readonly #autoPadding: number
    readonly #tabColor: string | undefined

    constructor(name: string, sheetOptions: WorksheetOptions) {
      this.#baseName = name
      this.#options = sheetOptions
      this.#tabColor = sheetOptions.tabColor === undefined ? undefined : normalizeArgb(sheetOptions.tabColor, 'tabColor')
      this.#columns = sheetOptions.columns ?? []
      if (this.#columns.length > MAX_COLUMNS) throw limitError(`A sheet has at most ${MAX_COLUMNS} columns; ${this.#columns.length} were given.`, { columns: this.#columns.length })
      this.#hasHeader = this.#columns.some((column) => column.header !== undefined)
      const headerRows = sheetOptions.headerRows ?? []
      if (headerRows.length > MAX_HEADER_ROWS) throw limitError(`headerRows holds at most ${MAX_HEADER_ROWS} rows; ${headerRows.length} were given.`, { headerRows: headerRows.length })
      this.#headerCount = headerRows.length + (this.#hasHeader ? 1 : 0)
      const headerHeight = sheetOptions.headerHeight
      if (headerHeight !== undefined && (!Number.isFinite(headerHeight) || headerHeight <= 0 || headerHeight > MAX_ROW_HEIGHT)) throw limitError(`headerHeight must be above 0 and at most ${MAX_ROW_HEIGHT} points.`, { headerHeight })
      this.#headerHeight = headerHeight
      this.#headerRows = headerRows
      const headerMerges: { readonly range: string; readonly box: MergeBox }[] = []
      for (const range of sheetOptions.headerMerges ?? []) {
        const box = mergeBox(range)
        if (box.bottom > this.#headerCount) throw limitError(`"${range}" is outside the header block, rows 1 to ${this.#headerCount}.`, { range, headerCount: this.#headerCount })
        if (headerMerges.some((other) => overlaps(box, other.box))) throw limitError(`"${range}" overlaps another header merge.`, { range })
        headerMerges.push({ range, box })
      }
      this.#headerMerges = headerMerges
      this.#rowLimit = Math.min(MAX_ROWS, Math.max(this.#headerCount + 1, sheetOptions.rowLimit ?? MAX_ROWS))
      this.#headerStyle = sheetOptions.headerStyle ?? { font: { bold: true } }
      validateStyleColors(this.#headerStyle, 'headerStyle')
      this.#headerRows = this.#headerRows.map((row) => row.map((cell, index) => headerCell(cell, this.#columns[index], this.#headerStyle)))
      for (const column of this.#columns) {
        if (column.style !== undefined) validateStyleColors(column.style, 'columns.style')
        if (column.headerStyle !== undefined) validateStyleColors(column.headerStyle, 'columns.headerStyle')
      }
      this.#maxColumn = this.#columns.length
      const auto = sheetOptions.autoWidth ?? {}
      this.#autoSample = auto.sample ?? AUTO_WIDTH_SAMPLE
      this.#autoMin = auto.min ?? AUTO_WIDTH_MIN
      this.#autoMax = auto.max ?? AUTO_WIDTH_MAX
      this.#autoPadding = auto.padding ?? AUTO_WIDTH_PADDING
      if (!Number.isInteger(this.#autoSample) || this.#autoSample < 1) throw limitError(`autoWidth.sample must be a whole number of at least 1.`, { sample: this.#autoSample })
      if (!Number.isInteger(this.#autoMin) || this.#autoMin < 0) throw limitError(`autoWidth.min must be a whole number of at least 0.`, { min: this.#autoMin })
      if (!Number.isInteger(this.#autoMax) || this.#autoMax < this.#autoMin || this.#autoMax > EXCEL_MAX_WIDTH) throw limitError(`autoWidth.max must be a whole number from autoWidth.min to ${EXCEL_MAX_WIDTH}.`, { max: this.#autoMax })
      if (!Number.isInteger(this.#autoPadding) || this.#autoPadding < 0) throw limitError(`autoWidth.padding must be a whole number of at least 0.`, { padding: this.#autoPadding })
      const print = sheetOptions.print
      if (print !== undefined) {
        const { fitToWidth, fitToHeight, margins } = print
        if (fitToWidth !== undefined && (!Number.isInteger(fitToWidth) || fitToWidth < 1)) throw limitError(`print.fitToWidth must be a whole number of at least 1.`, { fitToWidth })
        if (fitToHeight !== undefined && (!Number.isInteger(fitToHeight) || fitToHeight < 0)) throw limitError(`print.fitToHeight must be a whole number of at least 0.`, { fitToHeight })
        for (const [key, value] of Object.entries(margins ?? {})) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw limitError(`print.margins.${key} must be a number of inches, at least 0.`, { [key]: value })
        }
      }
      if (this.#columns.some((column) => column.width === 'auto')) {
        this.#widths = this.#columns.map((column) => (column.header === undefined ? 0 : column.header.length))
        this.#held = []
      }
      this.#name = sheetName(name, taken, nameReplacement)
      taken.add(this.#name.toLowerCase())
    }

    get name(): string {
      return this.#name
    }

    get rows(): number {
      return this.#dataRows
    }

    #styleFor(column: number, value: CellValue, rowStyle: CellStyle | undefined, cellStyle: CellStyle | undefined): number {
      const kind: DateKind = dateKindOf(value)
      const link = linkStyle !== undefined && isLinkCell(value)
      const columnStyle = this.#columns[column]?.style
      if (rowStyle === undefined && cellStyle === undefined) {
        const key = `${column}:${kind ?? ''}${link ? ':link' : ''}`
        const cached = this.#columnStyles.get(key)
        if (cached !== undefined) return cached
        const base = link ? mergeStyles(linkStyle, columnStyle) : columnStyle
        const index = styles.index(this.#withDateFormat(base, kind))
        this.#columnStyles.set(key, index)
        return index
      }
      return styles.index(this.#withDateFormat(mergeStyles(link ? linkStyle : undefined, columnStyle, rowStyle, cellStyle), kind))
    }

    #fitsPage(): boolean {
      const print = this.#options.print
      return print?.fitToWidth !== undefined || print?.fitToHeight !== undefined
    }

    /** `printOptions`, `pageMargins` and `pageSetup`, in CT_Worksheet order; without `print` they are the old margins alone. */
    #printXml(): string {
      const print = this.#options.print
      const printOptions = print?.gridLines === true || print?.center === true ? `<printOptions${print.gridLines === true ? ' gridLines="1"' : ''}${print.center === true ? ' horizontalCentered="1"' : ''}/>` : ''
      const m = print?.margins
      const margins = `<pageMargins left="${m?.left ?? 0.7}" right="${m?.right ?? 0.7}" top="${m?.top ?? 0.75}" bottom="${m?.bottom ?? 0.75}" header="${m?.header ?? 0.3}" footer="${m?.footer ?? 0.3}"/>`
      if (print === undefined) return margins
      const paper = print.paperSize === undefined ? '' : ` paperSize="${PAPER_SIZE[print.paperSize]}"`
      const orientation = print.orientation === undefined ? '' : ` orientation="${print.orientation}"`
      const fit = this.#fitsPage() ? ` fitToWidth="${print.fitToWidth ?? 1}" fitToHeight="${print.fitToHeight ?? 1}"` : ''
      const setup = orientation === '' && paper === '' && fit === '' ? '' : `<pageSetup${paper}${orientation}${fit}/>`
      return printOptions + margins + setup
    }

    #withDateFormat(style: CellStyle | undefined, kind: DateKind): CellStyle | undefined {
      if (kind === undefined || style?.numFmt !== undefined) return style
      return { ...style, numFmt: kind === 'date' ? DATE_FORMAT : DATETIME_FORMAT }
    }

    async #openPart(): Promise<void> {
      const writer = await output()
      const index = parts.length + 1
      parts.push({ name: this.#name, state: this.#options.state ?? 'visible', rows: 0 })
      this.#partIndex = index
      if (this.#options.print?.repeatHeader === true && this.#headerCount > 0) {
        titles.push(`<definedName name="_xlnm.Print_Titles" localSheetId="${index - 1}">${escapeText(`'${this.#name.replaceAll("'", "''")}'!$1:$${this.#headerCount}`)}</definedName>`)
      }
      this.#sink = await writer.openEntry(`xl/worksheets/sheet${index}.xml`, { level })
      this.#rowInPart = 0
      const tab = this.#tabColor === undefined ? '' : `<tabColor rgb="${escapeAttribute(this.#tabColor)}"/>`
      // CT_SheetPr order: tabColor, outlinePr, pageSetUpPr.
      const fitToPage = this.#fitsPage() ? '<pageSetUpPr fitToPage="1"/>' : ''
      const sheetPr = tab === '' && fitToPage === '' ? '' : `<sheetPr>${tab}${fitToPage}</sheetPr>`
      const freeze = this.#options.freeze
      const frozenRows = Math.max(0, freeze?.rows ?? 0)
      const frozenColumns = Math.max(0, freeze?.columns ?? 0)
      let pane = ''
      if (frozenRows > 0 || frozenColumns > 0) {
        const topLeft = `${columnLetter(frozenColumns)}${frozenRows + 1}`
        const active = frozenRows > 0 && frozenColumns > 0 ? 'bottomRight' : frozenRows > 0 ? 'bottomLeft' : 'topRight'
        pane = `<pane${frozenColumns > 0 ? ` xSplit="${frozenColumns}"` : ''}${frozenRows > 0 ? ` ySplit="${frozenRows}"` : ''} topLeftCell="${topLeft}" activePane="${active}" state="frozen"/><selection pane="${active}" activeCell="${topLeft}" sqref="${topLeft}"/>`
      }
      const grid = this.#options.showGridLines === false ? ' showGridLines="0"' : ''
      const formatAttributes = `${this.#options.defaultColumnWidth === undefined ? '' : ` baseColWidth="${this.#options.defaultColumnWidth}"`} defaultRowHeight="${this.#options.defaultRowHeight ?? 15}"${this.#options.defaultRowHeight === undefined ? '' : ' customHeight="1"'}`
      const cols = this.#columnsXml()
      await this.#write(
        `${XML}<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
          sheetPr +
          `<sheetViews><sheetView${grid}${parts.length === 1 ? ' tabSelected="1"' : ''} workbookViewId="0">${pane}</sheetView></sheetViews>` +
          `<sheetFormatPr${formatAttributes}/>` +
          cols +
          '<sheetData>',
        true,
      )
      for (const row of this.#headerRows) await this.#writeRow(row, { style: this.#headerStyle, height: this.#headerHeight }, true)
      if (this.#hasHeader) {
        // Each header cell is the sheet's header style, then the column's own (a fill per column, say).
        const header = this.#columns.map((column): RowCell => {
          const text = column.header ?? null
          return column.headerStyle === undefined ? text : { value: text, style: mergeStyles(this.#headerStyle, column.headerStyle)! }
        })
        await this.#writeRow(header, { style: this.#headerStyle, height: this.#headerHeight }, true)
      }
      for (const { range, box } of this.#headerMerges) {
        this.#merges.push(range)
        this.#mergeBoxes.push(box)
      }
    }

    #columnsXml(): string {
      if (this.#columns.length === 0) return ''
      const entries: string[] = []
      this.#columns.forEach((column, index) => {
        const measured = this.#widths?.[index]
        const width = column.width === 'auto' ? Math.min(this.#autoMax, Math.max(this.#autoMin, Math.ceil((measured ?? 0) * 1.1) + this.#autoPadding)) : column.width
        if (width === undefined && column.hidden !== true && column.outlineLevel === undefined) return
        entries.push(
          `<col min="${index + 1}" max="${index + 1}"${width === undefined ? ' width="9.140625"' : ` width="${width}" customWidth="1"`}${column.hidden === true ? ' hidden="1"' : ''}${column.outlineLevel === undefined ? '' : ` outlineLevel="${column.outlineLevel}"`}/>`,
        )
      })
      return entries.length === 0 ? '' : `<cols>${entries.join('')}</cols>`
    }

    /** Adds text to the buffer; writes it once the buffer passes 256 KiB (or at once when `now`). */
    async #write(text: string, now = false): Promise<void> {
      this.#buffer.push(text)
      this.#bufferedChars += text.length
      if (now || this.#bufferedChars >= CHUNK_CHARS) await this.#flush()
    }

    async #flush(): Promise<void> {
      if (this.#buffer.length === 0 || this.#sink === undefined) return
      const text = this.#buffer.join('')
      this.#buffer = []
      this.#bufferedChars = 0
      await this.#sink.write(Buffer.from(text, 'utf8'))
    }

    async #writeRow(values: RowValues, rowOptions: RowOptions | undefined, header = false): Promise<void> {
      if (this.#rowInPart >= this.#rowLimit) {
        if ((this.#options.maxRows ?? 'split') === 'error') {
          throw limitError(`Sheet "${this.#name}" is full: a sheet holds at most ${this.#rowLimit} rows.`, { sheet: this.#name, rows: this.#rowLimit })
        }
        await this.#closePart()
        this.#part += 1
        this.#name = sheetName(`${this.#baseName} (${this.#part})`, taken, nameReplacement)
        taken.add(this.#name.toLowerCase())
        await this.#openPart()
      }
      this.#rowInPart += 1
      const rowNumber = this.#rowInPart
      const cells = Array.isArray(values)
        ? (values as readonly RowCell[])
        : this.#columns.map((column) => (values as Readonly<Record<string, RowCell>>)[column.key ?? ''])
      if (cells.length > MAX_COLUMNS) throw limitError(`A row has at most ${MAX_COLUMNS} cells; this one has ${cells.length}.`, { cells: cells.length })
      if (cells.length > this.#maxColumn) this.#maxColumn = cells.length
      const rowStyle = rowOptions?.style
      let cellsXml = ''
      let pictureHeight: number | undefined
      for (let column = 0; column < cells.length; column++) {
        const cell = cells[column]
        const styled = cell !== undefined && cell !== null && isStyledCell(cell)
        const raw = styled ? cell.value : (cell as CellValue)
        const as = header ? undefined : (this.#columns[column]?.as ?? this.#options.as)
        const value = as !== undefined && as !== 'text' && typeof raw === 'string' ? typedText(raw, as) : raw
        if (isPictureValue(value)) {
          pictures ??= createPictureRegistry(options.pictures, options.signal)
          // Registered now, never awaited: the cell below is complete without the picture (ADR 0019).
          const box = pictures.add(this.#partIndex, rowNumber - 1, column, value)
          if (box !== undefined) pictureHeight = Math.max(pictureHeight ?? 0, pictureRowHeight(box))
        }
        // The header row is not a data cell: its style comes from headerStyle only.
        const dynamic = header ? undefined : this.#columns[column]?.cellStyle?.(value, values)
        const style = this.#styleFor(column, value, rowStyle, mergeStyles(dynamic, styled ? cell.style : undefined))
        cellsXml += cellXml(`${columnLetter(column)}${rowNumber}`, value, style, serial)
      }
      const height = rowOptions?.height ?? pictureHeight
      const xml = `<row r="${rowNumber}"${height === undefined ? '' : ` ht="${height}" customHeight="1"`}${rowOptions?.hidden === true ? ' hidden="1"' : ''}${rowOptions?.outlineLevel === undefined ? '' : ` outlineLevel="${rowOptions.outlineLevel}"`}>${cellsXml}</row>`
      await this.#write(xml)
      if (!header) {
        this.#dataRows += 1
        parts[parts.length - 1]!.rows += 1
        totalRows += 1
        if (totalRows % progressEvery === 0) await options.onProgress?.({ sheet: this.#name, rows: totalRows, bytes: zip?.bytes ?? 0 })
      }
    }

    async #closePart(): Promise<void> {
      await this.#write('</sheetData>')
      const filter = this.#options.autoFilter
      if (filter !== undefined && filter !== false) {
        const range = filter === true ? `A${Math.max(1, this.#headerCount)}:${columnLetter(Math.max(0, this.#maxColumn - 1))}${Math.max(1, this.#rowInPart)}` : filter
        await this.#write(`<autoFilter ref="${escapeAttribute(range)}"/>`)
      }
      if (this.#merges.length > 0) {
        await this.#write(`<mergeCells count="${this.#merges.length}">${this.#merges.map((range) => `<mergeCell ref="${range}"/>`).join('')}</mergeCells>`)
        this.#merges.length = 0
        this.#mergeBoxes.length = 0
      }
      await this.#write(`${this.#printXml()}${pictures?.hasPart(this.#partIndex) === true ? '<drawing r:id="rId1"/>' : ''}</worksheet>`, true)
      await this.#sink?.close()
      this.#sink = undefined
    }

    /** With `'auto'` widths the first rows are held until the widths are known, then written in order. */
    async #release(): Promise<void> {
      const held = this.#held
      if (held === undefined) return
      this.#held = undefined
      await this.#openPart()
      for (const row of held) await this.#writeRow(row.values, row.options)
    }

    addRow(values: RowValues, rowOptions?: RowOptions | CellStyle): Promise<void> {
      guardPictures(values)
      const normalized: RowOptions | undefined = rowOptions === undefined ? undefined : isRowOptions(rowOptions) ? rowOptions : { style: rowOptions }
      return enqueue(async () => {
        checkSignal()
        if (this.#ended || closed) throw limitError(`Sheet "${this.#name}" has ended: rows must be written before the next sheet starts and before close().`, { sheet: this.#name })
        if (this !== current) throw limitError(`Sheet "${this.#name}" is not the open sheet.`, { sheet: this.#name })
        if (this.#held !== undefined) {
          const cells = Array.isArray(values) ? (values as readonly RowCell[]) : this.#columns.map((column) => (values as Readonly<Record<string, RowCell>>)[column.key ?? ''])
          cells.forEach((cell, index) => {
            const value = cell !== undefined && cell !== null && isStyledCell(cell) ? cell.value : (cell as CellValue)
            if (this.#widths !== undefined && index < this.#widths.length) this.#widths[index] = Math.max(this.#widths[index] ?? 0, displayLength(value))
          })
          this.#held.push({ values, options: normalized })
          if (this.#held.length >= this.#autoSample) await this.#release()
          return
        }
        if (this.#sink === undefined) await this.#openPart()
        await this.#writeRow(values, normalized)
      })
    }

    mergeCells(range: string): void {
      const box = mergeBox(range)
      if (this.#merges.length >= MAX_MERGES) throw limitError(`A sheet holds at most ${MAX_MERGES} merged ranges.`, { sheet: this.#name })
      // Header merges are checked here too: before the first row they are not yet on the part.
      if ([...this.#mergeBoxes, ...this.#headerMerges.map((header) => header.box)].some((other) => overlaps(box, other))) throw limitError(`"${range}" overlaps a merge already on this sheet.`, { range })
      this.#merges.push(range)
      this.#mergeBoxes.push(box)
    }

    /** Closes the sheet's entry. Internal callers already run on the chain, so this does not enqueue. */
    async finish(): Promise<void> {
      if (this.#ended) return
      this.#ended = true
      if (this.#held !== undefined) await this.#release()
      if (this.#sink === undefined) await this.#openPart()
      await this.#closePart()
    }

    end(): Promise<void> {
      return enqueue(() => this.finish())
    }
  }

  return {
    addWorksheet(name, sheetOptions = {}) {
      if (closed) throw limitError('The workbook is closed.', {})
      const previous = current
      const sheet = new SheetWriter(name, sheetOptions)
      current = sheet
      if (previous !== undefined) void enqueue(() => previous.finish()).catch(() => undefined)
      return sheet
    },

    async close(): Promise<WriteResult> {
      if (closed) throw limitError('The workbook is already closed.', {})
      closed = true
      const last = current
      try {
        return await enqueue(async () => {
          checkSignal()
          if (last === undefined) {
            current = new SheetWriter('Sheet1', {})
            await current.finish()
          } else {
            await last.finish()
          }
          const writer = await output()
          // Pending pictures are awaited here, after the last sheet; their parts come before the workbook parts.
          const written = await pictures?.write(writer, level)
          const now = new Date()
          const properties = options.properties ?? {}
          await writer.text(
            '[Content_Types].xml',
            `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
              '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
              '<Default Extension="xml" ContentType="application/xml"/>' +
              (written?.extensions ?? []).map((extension) => `<Default Extension="${extension}" ContentType="image/${extension}"/>`).join('') +
              '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
              '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
              '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
              '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
              parts.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
              (written?.drawings ?? []).map(({ drawing }) => `<Override PartName="/xl/drawings/drawing${drawing}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`).join('') +
              '</Types>',
            { level },
          )
          await writer.text(
            '_rels/.rels',
            `${XML}<Relationships xmlns="${NS_PKG_REL}">` +
              '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
              '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
              '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
              '</Relationships>',
            { level },
          )
          await writer.text(
            'docProps/core.xml',
            `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
              (properties.title === undefined ? '' : `<dc:title>${escapeText(properties.title)}</dc:title>`) +
              (properties.subject === undefined ? '' : `<dc:subject>${escapeText(properties.subject)}</dc:subject>`) +
              `<dc:creator>${escapeText(properties.creator ?? 'Factoria')}</dc:creator>` +
              `<dcterms:created xsi:type="dcterms:W3CDTF">${iso(properties.created ?? now)}</dcterms:created>` +
              `<dcterms:modified xsi:type="dcterms:W3CDTF">${iso(properties.modified ?? now)}</dcterms:modified>` +
              '</cp:coreProperties>',
            { level },
          )
          await writer.text(
            'docProps/app.xml',
            `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Factoria</Application>${properties.company === undefined ? '' : `<Company>${escapeText(properties.company)}</Company>`}</Properties>`,
            { level },
          )
          await writer.text(
            'xl/workbook.xml',
            `${XML}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">` +
              (serial.date1904 ? '<workbookPr date1904="1"/>' : '<workbookPr/>') +
              '<bookViews><workbookView/></bookViews><sheets>' +
              parts.map((part, index) => `<sheet name="${escapeAttribute(part.name)}" sheetId="${index + 1}"${part.state === 'visible' ? '' : ` state="${part.state}"`} r:id="rId${index + 1}"/>`).join('') +
              '</sheets>' +
              (titles.length === 0 ? '' : `<definedNames>${titles.join('')}</definedNames>`) +
              (options.fullCalcOnLoad === false ? '' : '<calcPr fullCalcOnLoad="1"/>') +
              '</workbook>',
            { level },
          )
          await writer.text(
            'xl/_rels/workbook.xml.rels',
            `${XML}<Relationships xmlns="${NS_PKG_REL}">` +
              parts.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('') +
              `<Relationship Id="rId${parts.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
              '</Relationships>',
            { level },
          )
          await writer.text('xl/styles.xml', styles.xml(), { level })
          checkSignal()
          await writer.close()
          const bytes = writer.bytes
          await pictures?.dispose()
          if (temporaryDirectory !== undefined && outputPath !== undefined) {
            const { disk, key } = target as { readonly disk: Disk; readonly key: string }
            if (typeof disk.putFile !== 'function') throw new FactoriaError('FCT_E107', 'This disk cannot upload a file from the local file system (it has no putFile).', { meta: { key } })
            await disk.putFile(key, outputPath, {
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            })
            await rm(temporaryDirectory, { recursive: true, force: true })
            temporaryDirectory = undefined
          }
          await options.onProgress?.({ sheet: parts.at(-1)?.name ?? '', rows: totalRows, bytes })
          return { sheets: parts.map((part) => ({ name: part.name, rows: part.rows })), rows: totalRows, bytes, ...(written === undefined ? {} : { pictures: written.result }) }
        })
      } catch (error) {
        await discard(error)
        throw error
      }
    },
  }
}
