/**
 * Streaming row sources for imports: RFC 4180 CSV and NDJSON, decoded chunk by chunk (constant memory).
 * Every limit is enforced while reading, so a hostile file cannot grow memory: fields per record, bytes per
 * field, and bytes per NDJSON line. Malformed input is FCT_E127 with the line where it starts.
 */
import { FactoriaError } from '@factoria-js/core'
import type { ImportSource } from './contracts.ts'

type Chunks = string | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>

export interface CsvOptions {
  /** Most fields one record may have. Default 10 000. */
  readonly maxFields?: number
  /** Most bytes (UTF-16 code units, a close bound) one field may hold. Default 1 000 000. */
  readonly maxFieldBytes?: number
}

const DEFAULT_MAX_FIELDS = 10_000
const DEFAULT_MAX_FIELD = 1_000_000

function malformed(message: string, line: number): FactoriaError {
  return new FactoriaError('FCT_E127', `${message} (line ${line}).`, { expose: true, meta: { line } })
}

async function* textChunks(input: Chunks): AsyncGenerator<string> {
  if (typeof input === 'string') {
    yield input
    return
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const iterable: AsyncIterable<Uint8Array | string> = input instanceof ReadableStream ? (input as unknown as AsyncIterable<Uint8Array>) : input
  try {
    for await (const chunk of iterable) yield typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    const rest = decoder.decode()
    if (rest !== '') yield rest
  } catch (error) {
    if (error instanceof TypeError && (error as { code?: string }).code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      throw new FactoriaError('FCT_E127', 'The file is not valid UTF-8; save it as UTF-8 and import it again.', { expose: true, cause: error })
    }
    throw error
  }
}

/** One parsed CSV record and the physical line it starts on (1-based, header included). */
export interface CsvRecord {
  readonly line: number
  readonly fields: string[]
}

/**
 * Records of a CSV text stream. Quoted fields may hold commas, quotes (`""`) and newlines; a quote anywhere
 * else, or text after a closing quote, is FCT_E127. Yields arrays of fields (use `parseCsvRecords` for lines).
 */
export async function* parseCsv(input: Chunks, options: CsvOptions = {}): AsyncGenerator<string[]> {
  for await (const record of parseCsvRecords(input, options)) yield record.fields
}

export async function* parseCsvRecords(input: Chunks, options: CsvOptions = {}): AsyncGenerator<CsvRecord> {
  const maxFields = options.maxFields ?? DEFAULT_MAX_FIELDS
  const maxField = options.maxFieldBytes ?? DEFAULT_MAX_FIELD
  let field = ''
  let record: string[] = []
  // 'start' (beginning of a field), 'plain' (unquoted text), 'quoted', 'afterQuote' (a quote seen inside quotes:
  // either the end of the field or the first half of `""`).
  let state: 'start' | 'plain' | 'quoted' | 'afterQuote' = 'start'
  let first = true
  let pendingCr = false
  let line = 1
  let recordLine = 1
  const push = (): void => {
    record.push(field)
    field = ''
    if (record.length > maxFields) throw malformed(`A CSV record has more than ${maxFields} fields`, recordLine)
  }
  const grow = (char: string): void => {
    field += char
    if (field.length > maxField) throw malformed(`A CSV field is longer than ${maxField} bytes${state === 'quoted' ? ' (an unclosed quote?)' : ''}`, recordLine)
  }
  for await (let chunk of textChunks(input)) {
    if (first) {
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1)
      if (chunk === '') continue
      first = false
    }
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index]!
      if (pendingCr) {
        pendingCr = false
        if (char === '\n') continue
      }
      if (state === 'quoted') {
        if (char === '"') state = 'afterQuote'
        else {
          if (char === '\n' || char === '\r') line++
          if (char === '\r' && chunk[index + 1] === '\n') {
            grow('\r')
            index++
            grow('\n')
            continue
          }
          grow(char)
        }
        continue
      }
      if (state === 'afterQuote') {
        if (char === '"') {
          // `""` inside a quoted field (possibly split across chunks): one literal quote.
          grow('"')
          state = 'quoted'
          continue
        }
        if (char !== ',' && char !== '\n' && char !== '\r') throw malformed(`Text after a closing quote in a CSV field`, recordLine)
        state = 'plain'
      }
      if (char === ',') {
        push()
        state = 'start'
      } else if (char === '\n' || char === '\r') {
        push()
        if (!(record.length === 1 && record[0] === '')) yield { line: recordLine, fields: record }
        record = []
        state = 'start'
        line++
        recordLine = line
        if (char === '\r') pendingCr = true
      } else if (char === '"') {
        if (state !== 'start') throw malformed('A quote inside an unquoted CSV field (quote the whole field and double the quote)', recordLine)
        state = 'quoted'
      } else {
        grow(char)
        state = 'plain'
      }
    }
  }
  if (state === 'quoted') throw malformed('The CSV ends inside a quoted field', recordLine)
  if (field !== '' || record.length > 0 || state === 'afterQuote') {
    push()
    yield { line: recordLine, fields: record }
  }
}

/** Objects of an NDJSON text stream (blank lines skipped), with their line numbers. */
async function* parseNdjson(input: Chunks, maxLine: number): AsyncGenerator<{ readonly line: number; readonly row: Record<string, unknown> }> {
  let buffer = ''
  let line = 0
  const parse = (text: string): Record<string, unknown> | undefined => {
    line++
    if (text.trim() === '') return undefined
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      throw malformed('This NDJSON line is not valid JSON', line)
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed('This NDJSON line is not an object', line)
    return value as Record<string, unknown>
  }
  for await (const chunk of textChunks(input)) {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const parsed = parse(buffer.slice(0, newline))
      if (parsed !== undefined) yield { line, row: parsed }
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
    }
    if (buffer.length > maxLine) throw malformed(`An NDJSON line is longer than ${maxLine} bytes`, line + 1)
  }
  const last = parse(buffer)
  if (last !== undefined) yield { line, row: last }
}

/**
 * Rows of any import source, as null-prototype objects with the line they start on. A CSV's first record is
 * the header; a header named `__proto__` is then an ordinary key, never the prototype.
 */
export async function* rowsOf(source: ImportSource, options: CsvOptions = {}): AsyncGenerator<{ readonly line: number; readonly row: Record<string, unknown> }> {
  if ('rows' in source) {
    let line = 0
    for await (const row of source.rows as AsyncIterable<Readonly<Record<string, unknown>>>) yield { line: ++line, row: Object.assign(Object.create(null) as Record<string, unknown>, row) }
    return
  }
  if ('ndjson' in source) {
    yield* parseNdjson(source.ndjson, options.maxFieldBytes ?? DEFAULT_MAX_FIELD)
    return
  }
  let header: string[] | undefined
  for await (const record of parseCsvRecords(source.csv, options)) {
    if (header === undefined) {
      header = record.fields.map((name) => name.trim())
      if (new Set(header).size !== header.length) throw malformed('The CSV header repeats a column name', record.line)
      continue
    }
    const row = Object.create(null) as Record<string, unknown>
    for (const [index, name] of header.entries()) row[name] = record.fields[index] ?? ''
    yield { line: record.line, row }
  }
}
