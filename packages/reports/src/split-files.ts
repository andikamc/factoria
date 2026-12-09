/** Writes rows into local part files with rotation, backpressure and per-part SHA-256: the file-system form of {@link splitWriter}. */
import { createHash } from 'node:crypto'
import type { Hash } from 'node:crypto'
import { createWriteStream } from '@factoria-js/support/fs'
import type { WriteStream } from '@factoria-js/support/fs'
import { rename, rm } from '@factoria-js/support/fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import type { ExportColumn, ExportWriter } from './contracts.ts'

const FILENAME_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/

/** One row for {@link writeSplitFiles}: an array read by column position, or an object read by `column.key`. */
export type SplitFilesRow = readonly unknown[] | Readonly<Record<string, unknown>>

/**
 * How parts are named. `'single-when-one'` (default) writes a lone part as `<prefix>.<ext>`; more parts are
 * always numbered. `'numbered'` names every part `<prefix>_partNNN.<ext>`, even a lone one.
 */
export type SplitFilesNaming = 'numbered' | 'single-when-one'

/** Options for {@link writeSplitFiles}. */
export interface SplitFilesOptions {
  /** Writer that turns rows into bytes. Sink-based writers (`open`) are refused. */
  readonly writer: ExportWriter
  /** Base name of the part files: 1–181 letters, digits, `.`, `_` or `-`, starting with a letter or digit. */
  readonly filenamePrefix: string
  /** Rotate before a row that would make the part exceed this many data rows. Positive integer. */
  readonly maxRows?: number
  /** Rotate before a row that would make the part exceed this many bytes, footer included. Positive number. */
  readonly maxBytes?: number
  /** Write the writer's header again at the start of every part after the first. Default `true`. */
  readonly repeatHeader?: boolean
  /** Part naming. Default `'single-when-one'`. */
  readonly naming?: SplitFilesNaming
  /** Aborts the write. The write rejects with `signal.reason`, and the part files written so far are removed. */
  readonly signal?: AbortSignal
  /** Called every `progressEvery` rows with the rows and parts written so far. */
  readonly onProgress?: (progress: { readonly rows: number; readonly parts: number }) => void | Promise<void>
  /** Rows between `onProgress` calls. Positive integer. Default 10 000. */
  readonly progressEvery?: number
  /** Called once per row written. */
  readonly onRow?: () => void
}

/** One part file written by {@link writeSplitFiles}. */
export interface SplitFilePart {
  /** File name, relative to the directory. */
  readonly filename: string
  /** Full path of the file. */
  readonly path: string
  /** Data rows in the part, not counting header or footer. */
  readonly rows: number
  /** Size of the part in bytes, header and footer included. */
  readonly bytes: number
  /** Hex SHA-256 of the part's bytes as written. */
  readonly sha256: string
}

/** Result of {@link writeSplitFiles}. `parts` is empty when there were no rows, and then no file is written. */
export interface SplitFilesResult {
  /** Data rows written across all parts. */
  readonly totalRows: number
  /** Bytes written across all parts. */
  readonly totalBytes: number
  /** The part files, in order. */
  readonly parts: readonly SplitFilePart[]
}

interface OpenPart {
  readonly filename: string
  readonly path: string
  readonly stream: WriteStream
  readonly hash: Hash
  rows: number
  bytes: number
  error: unknown
}

function byteLength(chunk: string | Uint8Array | undefined): number {
  if (chunk === undefined) return 0
  return typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
}

function toBuffer(chunk: string | Uint8Array): Buffer {
  return typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
}

function isPositional(row: SplitFilesRow): row is readonly unknown[] {
  return Array.isArray(row)
}

function valuesOf(row: SplitFilesRow, columns: readonly ExportColumn[]): unknown[] {
  if (isPositional(row)) return columns.map((_, index) => row[index])
  return columns.map((column) => row[column.key])
}

function openPart(directory: string, filename: string, created: Set<string>): OpenPart {
  const path = join(directory, filename)
  const stream = createWriteStream(path, { mode: 0o600 })
  const part: OpenPart = { filename, path, stream, hash: createHash('sha256'), rows: 0, bytes: 0, error: undefined }
  stream.on('error', (error: unknown) => {
    part.error = error
  })
  created.add(path)
  return part
}

/** Writes one chunk and waits for `drain` when the stream's buffer is full; an abort rejects the wait. */
async function writeTo(part: OpenPart, buf: Buffer, signal: AbortSignal | undefined): Promise<void> {
  if (part.error !== undefined) throw part.error
  part.hash.update(buf)
  part.bytes += buf.byteLength
  if (part.stream.write(buf)) return
  await new Promise<void>((resolve, reject) => {
    const stream = part.stream
    const cleanup = (): void => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    const onDrain = (): void => {
      cleanup()
      resolve()
    }
    const onError = (error: unknown): void => {
      cleanup()
      reject(error)
    }
    const onAbort = (): void => {
      cleanup()
      reject(signal?.reason)
    }
    stream.on('drain', onDrain)
    stream.on('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Writes the footer, closes the file and returns its record. */
async function closePart(part: OpenPart, footer: string | Uint8Array | undefined, signal: AbortSignal | undefined): Promise<SplitFilePart> {
  if (footer !== undefined) await writeTo(part, toBuffer(footer), signal)
  const closed = once(part.stream, 'close').catch(() => undefined)
  part.stream.end()
  await closed
  if (part.error !== undefined) throw part.error
  return { filename: part.filename, path: part.path, rows: part.rows, bytes: part.bytes, sha256: part.hash.digest('hex') }
}

/** Closes an open part without a footer, for cleanup after an error. */
async function destroyPart(part: OpenPart): Promise<void> {
  if (part.stream.closed) return
  const closed = once(part.stream, 'close').catch(() => undefined)
  part.stream.destroy()
  await closed
}

/**
 * Streams `rows` through `options.writer` into part files in `directory`, the file-system form of
 * {@link splitWriter}. Split rules are the same as a tracked export's:
 *
 * - The first part opens with the first row, so zero rows write no file and return `parts: []`.
 * - A part rotates before a row when it already holds a row and either `maxRows` is reached, or its bytes plus
 *   that row plus the writer's footer would exceed `maxBytes`.
 * - The header is written at the start of part 1, and again at the start of each later part when `repeatHeader`
 *   is true (the default).
 *
 * Naming: parts are `<prefix>_part001.<ext>`, `<prefix>_part002.<ext>`, … A lone part is `<prefix>.<ext>` under
 * the default `'single-when-one'`. Files are created with mode `0o600`. Each part's SHA-256 is computed while
 * it is written.
 *
 * Object rows are read by `column.key`, array rows by position. `ExportColumn.format` is not applied here.
 *
 * On error or abort, every part this call wrote is deleted, and the promise rejects. An abort rejects with
 * `signal.reason`, as `createExports()` does. An abort is checked between rows, so a row source that never
 * yields again is not interrupted.
 *
 * @throws FactoriaError FCT_E082 for a sink-based writer, an invalid prefix, `maxRows`, `maxBytes`, `progressEvery`
 * or `naming`, or no columns.
 */
export async function writeSplitFiles(
  directory: string,
  columns: readonly ExportColumn[],
  rows: AsyncIterable<SplitFilesRow> | Iterable<SplitFilesRow>,
  options: SplitFilesOptions,
): Promise<SplitFilesResult> {
  const { writer, filenamePrefix, maxRows, maxBytes, signal } = options
  const repeatHeader = options.repeatHeader ?? true
  const naming = options.naming ?? 'single-when-one'
  const progressEvery = options.progressEvery ?? 10_000
  if (writer.open !== undefined) {
    throw new FactoriaError('FCT_E082', 'writeSplitFiles() does not support sink-based writers (writer.open).')
  }
  if (!FILENAME_PREFIX.test(filenamePrefix)) {
    throw new FactoriaError('FCT_E082', 'writeSplitFiles(): filenamePrefix must be 1–181 letters, digits, ., _ or -, starting with a letter or digit.')
  }
  if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
    throw new FactoriaError('FCT_E082', 'writeSplitFiles(): maxBytes must be a positive number.')
  }
  if (maxRows !== undefined && (!Number.isInteger(maxRows) || maxRows <= 0)) {
    throw new FactoriaError('FCT_E082', 'writeSplitFiles(): maxRows must be a positive integer.')
  }
  if (naming !== 'numbered' && naming !== 'single-when-one') {
    throw new FactoriaError('FCT_E082', "writeSplitFiles(): naming must be 'numbered' or 'single-when-one'.")
  }
  if (!Number.isInteger(progressEvery) || progressEvery <= 0) {
    throw new FactoriaError('FCT_E082', 'writeSplitFiles(): progressEvery must be a positive integer.')
  }
  if (columns.length === 0) {
    throw new FactoriaError('FCT_E082', 'writeSplitFiles(): needs at least one column.')
  }

  const footer = writer.end()
  const footerBytes = byteLength(footer)
  const parts: SplitFilePart[] = []
  // Every path this call created, so an error removes them all, including a part renamed at the end.
  const created = new Set<string>()
  let active: OpenPart | undefined
  let partNumber = 0
  let totalRows = 0

  try {
    for await (const row of rows) {
      signal?.throwIfAborted()
      const chunk = writer.row(valuesOf(row, columns), columns)
      const buf = toBuffer(chunk)
      if (active !== undefined) {
        const fullRows = maxRows !== undefined && active.rows >= maxRows
        const fullBytes = maxBytes !== undefined && active.bytes + buf.byteLength + footerBytes > maxBytes
        if (fullRows || fullBytes) {
          parts.push(await closePart(active, footer, signal))
          active = undefined
        }
      }
      if (active === undefined) {
        partNumber += 1
        active = openPart(directory, `${filenamePrefix}_part${String(partNumber).padStart(3, '0')}.${writer.extension}`, created)
        const header = partNumber === 1 || repeatHeader ? writer.start(columns) : undefined
        if (header !== undefined) await writeTo(active, toBuffer(header), signal)
      }
      await writeTo(active, buf, signal)
      active.rows += 1
      totalRows += 1
      options.onRow?.()
      if (totalRows % progressEvery === 0) await options.onProgress?.({ rows: totalRows, parts: partNumber })
    }
    if (active !== undefined) {
      parts.push(await closePart(active, footer, signal))
      active = undefined
    }
    const [only] = parts
    if (naming === 'single-when-one' && parts.length === 1 && only !== undefined) {
      const finalName = `${filenamePrefix}.${writer.extension}`
      const finalPath = join(directory, finalName)
      await rename(only.path, finalPath)
      created.delete(only.path)
      created.add(finalPath)
      parts[0] = { ...only, filename: finalName, path: finalPath }
    }
  } catch (error) {
    if (active !== undefined) await destroyPart(active)
    await Promise.all([...created].map((path) => rm(path, { force: true })))
    throw error
  }

  return {
    totalRows,
    totalBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    parts,
  }
}
