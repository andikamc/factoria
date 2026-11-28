/**
 * Adapters for `@factoria-js/reports`, on their own subpath (`@factoria-js/spreadsheet/reports`) so an app that only
 * writes workbooks never loads `reports`.
 *
 * - `xlsxWriter()` is an `ExportWriter` with `open()`: `defineExport({ format: xlsxWriter() })` streams a
 *   tracked export into a workbook, row by row, with flat memory and cancellation.
 * - A column can hold photo URLs: `columns: { photo: { picture: { loader } } }` writes them as picture cells.
 * - `xlsxRows(path)` is an `ImportSource`: a staged import reads an uploaded workbook row by row.
 */
import type { ExportColumn, ExportSink, ExportWriter, ImportSource } from '@factoria-js/reports'
import { openWorkbook } from './read/workbook.ts'
import type { ReadOptions, ReadValue } from './read/workbook.ts'
import type { PictureBox, PictureLoader, PictureResult, PictureValue } from './write/picture-types.ts'
import { createWorkbook } from './write/workbook.ts'
import type { ColumnDefinition, Worksheet, WorkbookOptions, WorksheetOptions } from './write/workbook.ts'

/** A column whose values are photo URLs, written as picture cells. */
export interface XlsxPictureColumn {
  /**
   * Makes the loader of one export run. It is closed when that run's workbook has closed, so its spool and its
   * time budget belong to the run. Pass `signal` on to `createPictureLoader()`, so a stopped run stops its downloads.
   */
  loader(signal: AbortSignal): PictureLoader
  /** Largest size in pixels. Default 60 × 60. */
  readonly box?: PictureBox
  /** The cell text shown with the link. Default: the URL. */
  readonly text?: string
}

/** Width, style and visibility of one export column, and whether its values are photo URLs. */
export interface XlsxColumnOptions extends Omit<ColumnDefinition, 'key' | 'header'> {
  readonly picture?: XlsxPictureColumn
}

export interface XlsxWriterOptions extends Omit<WorkbookOptions, 'signal' | 'onProgress' | 'progressEvery'> {
  /** Sheet name. Default `Export`. */
  readonly sheet?: string
  /** Sheet options; the header row is frozen by default. */
  readonly worksheet?: Omit<WorksheetOptions, 'columns'>
  /** Width, style and visibility per column key; header text comes from the export's column labels. */
  readonly columns?: Readonly<Record<string, XlsxColumnOptions>>
  /** Called once per run that wrote a picture cell, after its workbook has closed, with what happened to the pictures. */
  readonly onPictures?: (result: PictureResult) => void | Promise<void>
}

/** A streaming `.xlsx` writer for `defineExport({ format: xlsxWriter() })`. */
/** The synchronous ExportWriter methods: never called, because `writeRows` uses `open()` when it exists. */
const unsupported = (): never => {
  throw new Error('xlsxWriter() writes through open(); a @factoria-js/reports version with ExportWriter.open calls it.')
}

export function xlsxWriter(options: XlsxWriterOptions = {}): ExportWriter {
  return {
    extension: 'xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    start: unsupported,
    row: unsupported,
    end: unsupported,
    async open(file: string, columns: readonly ExportColumn[], signal: AbortSignal): Promise<ExportSink> {
      const { sheet: _sheet, worksheet: _worksheet, columns: _columns, onPictures: _onPictures, ...workbookOptions } = options
      const book = createWorkbook(file, { ...workbookOptions, signal })
      // Every picture loader of the run, closed together; the current sheet's loaders are looked up by column position.
      const allLoaders: PictureLoader[] = []
      const closeLoaders = async (): Promise<void> => {
        await Promise.allSettled(allLoaders.map((load) => load.close()))
      }
      let sheet: Worksheet | undefined
      let sheetLoaders = new Map<number, { readonly load: PictureLoader; readonly column: XlsxPictureColumn }>()
      // Opens a worksheet with its columns; picture loaders are made once per column of that sheet, so one run may
      // hold several (one per picture column per sheet). Workbook.addWorksheet() ends the previous sheet itself.
      const useSheet = (name: string, sheetColumns: readonly ExportColumn[]): void => {
        sheet = book.addWorksheet(name, {
          freeze: { rows: 1 },
          ...options.worksheet,
          columns: sheetColumns.map((column) => {
            const { picture: _picture, ...definition } = options.columns?.[column.key] ?? {}
            return { key: column.key, header: column.label ?? column.key, ...definition }
          }),
        })
        sheetLoaders = new Map()
        sheetColumns.forEach((column, index) => {
          const picture = options.columns?.[column.key]?.picture
          if (picture === undefined) return
          const load = picture.loader(signal)
          allLoaders.push(load)
          sheetLoaders.set(index, { load, column: picture })
        })
      }
      try {
        if (columns.length > 0) useSheet(options.sheet ?? 'Export', columns)
      } catch (error) {
        await closeLoaders()
        throw error
      }
      const toCell = (value: unknown, index: number): unknown => {
        const entry = sheetLoaders.get(index)
        // Only a non-empty text is a photo URL; anything else is written as it is.
        if (entry === undefined || typeof value !== 'string' || value === '') return value
        const cell: PictureValue = {
          picture: entry.load(value),
          link: value,
          ...(entry.column.text === undefined ? {} : { text: entry.column.text }),
          ...(entry.column.box === undefined ? {} : { box: entry.column.box }),
        }
        return cell
      }
      return {
        row: (values) => sheet!.addRow((sheetLoaders.size === 0 ? values : values.map(toCell)) as never),
        // Switches to the next sheet; the workbook ends the previous one itself (see Workbook.addWorksheet).
        sheet: async (name: string, sheetColumns: readonly ExportColumn[]) => {
          useSheet(name, sheetColumns)
        },
        close: async () => {
          try {
            const result = await book.close()
            if (result.pictures !== undefined) await options.onPictures?.(result.pictures)
          } finally {
            // After the workbook, which reads the loaders' files until it has closed.
            await closeLoaders()
          }
        },
      }
    },
  }
}

/** Rows of one sheet as objects keyed by its header row, for a staged import (`{ rows }`). */
export function xlsxRows(path: string, options: Omit<ReadOptions, 'headers' | 'sheets' | 'sheetAny'> & { readonly sheet?: string | number; readonly headers?: 'raw' | 'slug' } = {}): ImportSource {
  const rows: AsyncIterable<Readonly<Record<string, ReadValue>>> = {
    async *[Symbol.asyncIterator]() {
      const workbook = await openWorkbook(path, options.limits === undefined ? {} : { limits: options.limits })
      try {
        for await (const row of workbook.rows(options.sheet, { ...options, headers: options.headers ?? 'raw' })) yield row.values as Readonly<Record<string, ReadValue>>
      } finally {
        await workbook.close()
      }
    },
  }
  return { rows }
}

export type { ColumnDefinition, PictureResult, WorksheetOptions }
