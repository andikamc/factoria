/** Built-in streaming export writers: CSV (RFC 4180, formula-injection guard), NDJSON, and part splitting. */
import { FactoriaError } from '@factoria-js/core'
import type { ExportColumn, ExportWriter } from './contracts.ts'
import { serialize } from './util.ts'

/**
 * Cells a spreadsheet would run as a formula: `=`, `+`, `-`, `@` first, a leading tab or CR (some apps strip it
 * and evaluate what follows), or any of those after leading whitespace (spaces, NBSP and other Unicode spaces
 * are trimmed by Excel and LibreOffice before evaluating).
 */
// The full-width forms (U+FF1D, U+FF0B, U+FF0D, U+FF20) are formula triggers too (OWASP).
// oxlint-disable-next-line no-control-regex
const FORMULA = /^[\t\r\u000b\f]|^[\s\u00a0\u2000-\u200b\u202f\u205f\u3000\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]/u

/**
 * How a cell that a spreadsheet would run as a formula is neutralised, chosen per writer.
 *
 * - `'prefix'` (default): the cell gets a leading apostrophe, so it opens as text. Excel accepts this
 *   on open, but a file Excel saves and re-opens can lose the apostrophe and evaluate the formula again.
 * - `'tab'`: the cell gets a leading tab inside its quotes. This survives an Excel save/re-open, at the
 *   cost of the tab becoming part of the value for anything that reads the file back.
 * - `'off'`: the value is written as-is. Only for data where a leading `=` is a formula you meant to emit;
 *   the caller owns the consequences.
 */
export type CsvInjectionGuard = 'prefix' | 'tab' | 'off'

/** Formatting options for {@link csvField}. */
export interface CsvFieldOptions {
  /** Field delimiter to quote against (single character, not `"`, CR, or LF). Default `','`. */
  readonly delimiter?: string
  /** Text written when `value` is `null` or `undefined`. Default `''`. */
  readonly nullValue?: string
  /** Replace CR/LF inside field values with a space (`' '`). Default `false`. */
  readonly sanitizeNewlines?: boolean
}

/** Options for {@link csvWriter}. */
export interface CsvWriterOptions {
  /** Emit a header row of column labels. Default `true`. */
  readonly header?: boolean
  /** Prepend a UTF-8 BOM (`\uFEFF`) so Excel detects UTF-8 encoding. Default `false`. */
  readonly bom?: boolean
  /** Formula-injection guard applied to string values. Default `'prefix'`. */
  readonly csvInjection?: CsvInjectionGuard
  /** Field separator: a single character, not `"`, `\r`, or `\n`. Default `','`. */
  readonly delimiter?: string
  /** Row terminator: `'\r\n'` (default, RFC 4180) or `'\n'`. */
  readonly lineEnding?: '\r\n' | '\n'
  /** Text written for `null` and `undefined` values. Default `''`. */
  readonly nullValue?: string
  /** Replace CR/LF inside field values with a space (`' '`). Default `false`. */
  readonly sanitizeNewlines?: boolean
  /**
   * Renders each value before it is quoted and escaped, for example a `Temporal` value in your own format.
   * Called for data values only, never for header labels; `column` is the value's column. Default: none.
   */
  readonly formatValue?: (value: unknown, column: ExportColumn) => unknown
}

/** Options for {@link splitWriter}. */
export interface SplitWriterOptions {
  /** Maximum byte size per part file before rotating to the next part. */
  readonly maxBytes?: number
  /** Maximum number of data rows per part file before rotating to the next part. */
  readonly maxRows?: number
  /** Re-emit `writer.start(columns)` at the start of every part file. Default `true`. */
  readonly repeatHeader?: boolean
}

/** Internal resolved split configuration read by `createExports()`. */
export interface SplitConfig {
  readonly writer: ExportWriter
  readonly maxBytes: number | undefined
  readonly maxRows: number | undefined
  readonly repeatHeader: boolean
}

const SPLIT_CONFIGS = new WeakMap<ExportWriter, SplitConfig>()

/** Returns the split configuration when `writer` was created with {@link splitWriter}, else `undefined`. */
export function getSplitConfig(writer: ExportWriter): SplitConfig | undefined {
  return SPLIT_CONFIGS.get(writer)
}

function validateDelimiter(delimiter: string | undefined): string {
  if (delimiter === undefined) return ','
  if (typeof delimiter !== 'string' || [...delimiter].length !== 1 || delimiter === '"' || delimiter === '\r' || delimiter === '\n') {
    throw new FactoriaError('FCT_E082', 'csvWriter(): delimiter must be a single character other than ", CR, or LF.')
  }
  return delimiter
}

function text(value: unknown, nullValue: string): string {
  if (value === null || value === undefined) return nullValue
  if (typeof value === 'number' && !Number.isFinite(value)) return ''
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : ''
  const plain = serialize(value)
  if (plain === null || plain === undefined) return ''
  if (typeof plain === 'string') return plain
  if (typeof plain === 'object') return JSON.stringify(plain)
  return String(plain)
}

/**
 * One CSV field. A value a spreadsheet would run as a formula is neutralised with the chosen `guard`
 * (default `'prefix'`), so `=HYPERLINK(…)` opens as text (OWASP CSV injection). Numbers are never
 * prefixed, so `-3` stays a number.
 */
export function csvField(value: unknown, guard: CsvInjectionGuard = 'prefix', options?: CsvFieldOptions): string {
  const delimiter = validateDelimiter(options?.delimiter)
  const nullValue = options?.nullValue ?? ''
  const sanitizeNewlines = options?.sanitizeNewlines === true
  let out = text(value, nullValue)
  if (sanitizeNewlines) out = out.replace(/\r\n|[\r\n]/g, ' ')
  if (typeof value === 'string' && guard !== 'off' && FORMULA.test(out)) out = guard === 'prefix' ? `'${out}` : `\t${out}`
  return out.includes(delimiter) || out.includes('"') || out.includes('\r') || out.includes('\n') || out !== out.trim()
    ? `"${out.replaceAll('"', '""')}"`
    : out
}

/**
 * RFC 4180 CSV writer by default: `,` delimiter, CRLF line ends, `"` doubled inside quoted fields, and a
 * header row of the labels. Supports custom `delimiter`, `lineEnding`, `nullValue`, and `sanitizeNewlines`.
 */
export function csvWriter(options: CsvWriterOptions = {}): ExportWriter {
  const guard = options.csvInjection ?? 'prefix'
  const delimiter = validateDelimiter(options.delimiter)
  const lineEnding = options.lineEnding ?? '\r\n'
  if (lineEnding !== '\r\n' && lineEnding !== '\n') {
    throw new FactoriaError('FCT_E082', "csvWriter(): lineEnding must be '\\r\\n' or '\\n'.")
  }
  const nullValue = options.nullValue ?? ''
  const sanitizeNewlines = options.sanitizeNewlines === true
  const fieldOptions: CsvFieldOptions = { delimiter, nullValue, sanitizeNewlines }
  const formatValue = options.formatValue
  return {
    extension: 'csv',
    contentType: 'text/csv; charset=utf-8',
    start: (columns: readonly ExportColumn[]) => {
      const bom = options.bom === true ? '\uFEFF' : ''
      return options.header === false ? bom || undefined : `${bom}${columns.map((column) => csvField(column.label ?? column.key, guard, fieldOptions)).join(delimiter)}${lineEnding}`
    },
    row: (values, columns) => `${values.map((value, index) => csvField(formatValue === undefined ? value : formatValue(value, columns[index]!), guard, fieldOptions)).join(delimiter)}${lineEnding}`,
    end: () => undefined,
  }
}

/** One JSON object per line, keyed by column key. */
export function ndjsonWriter(): ExportWriter {
  return {
    extension: 'ndjson',
    contentType: 'application/x-ndjson',
    start: () => undefined,
    row: (values, columns) => `${JSON.stringify(Object.fromEntries(columns.map((column, index) => [column.key, serialize(values[index] ?? null)])))}\n`,
    end: () => undefined,
  }
}

/**
 * Wraps a streaming {@link ExportWriter} so `createExports()` splits large runs into numbered part files
 * (`<runId>-0001.<ext>`, `<runId>-0002.<ext>`, …) whenever `maxBytes` or `maxRows` is reached, recording each
 * part's `{ path, rows, bytes, sha256 }` in `run.meta.parts`. Sink-based writers (`writer.open`) are refused.
 */
export function splitWriter(writer: ExportWriter, options: SplitWriterOptions = {}): ExportWriter {
  if (writer.open !== undefined) {
    throw new FactoriaError('FCT_E082', 'splitWriter() does not support sink-based writers (writer.open).')
  }
  if (options.maxBytes !== undefined && (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0)) {
    throw new FactoriaError('FCT_E082', 'splitWriter(): maxBytes must be a positive number.')
  }
  if (options.maxRows !== undefined && (!Number.isInteger(options.maxRows) || options.maxRows <= 0)) {
    throw new FactoriaError('FCT_E082', 'splitWriter(): maxRows must be a positive integer.')
  }
  const wrapped: ExportWriter = {
    extension: writer.extension,
    contentType: writer.contentType,
    start: (columns) => writer.start(columns),
    row: (values, columns) => writer.row(values, columns),
    end: () => writer.end(),
  }
  SPLIT_CONFIGS.set(wrapped, {
    writer,
    maxBytes: options.maxBytes,
    maxRows: options.maxRows,
    repeatHeader: options.repeatHeader ?? true,
  })
  return wrapped
}
