/**
 * Builds a ZIP from URLs: each entry is downloaded with the app's `fetch`, in a bounded pool, and written to the
 * archive as it arrives. A download that fails is recorded and skipped, and the archive stays valid. The package
 * makes no network call of its own: `fetch` is the one the app passes in.
 */
import { createWriteStream } from '@factoria-js/support/fs'
import { unlink } from '@factoria-js/support/fs/promises'
import type { Writable } from 'node:stream'
import { FactoriaError } from '@factoria-js/core'
import { ZipWriter } from './zip/writer.ts'

const DEFAULT_MAX_BYTES = 40 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_CONCURRENCY = 4
const DEFAULT_RETRY_DELAY_MS = 500
const MAX_PART = 120
const WINDOWS_INVALID = /[<>:"|?*]/g
// oxlint-disable-next-line no-control-regex -- removing control characters from entry names is the point
const CONTROL = /[\u0000-\u001f\u007f]/g

/** One archive entry: the name it is stored under and the URL it is downloaded from. */
export interface ZipUrlEntry {
  readonly name: string
  readonly url: string
}

/** Progress reported by `zipFromUrls` after each finished or failed entry. */
export interface ZipFromUrlsProgress {
  /** Entries completed so far (written plus failed). */
  readonly done: number
  /** Entries that failed so far. */
  readonly failed: number
  /** Total entries (the iterable's length when known upfront, otherwise entries seen so far). */
  readonly total: number
}

export interface ZipFromUrlsOptions {
  /** The app's HTTP client. Called as `fetch(url, { signal })`. */
  readonly fetch: (url: string, init: { readonly signal: AbortSignal }) => Promise<Response>
  /** Largest body accepted per file, in bytes. Default 40 MiB. */
  readonly maxBytes?: number
  /** Per request, in milliseconds. Default 20 000. */
  readonly timeoutMs?: number
  /** Downloads at once. Default 4. */
  readonly concurrency?: number
  /** One retry on a network error, a 429 or a 5xx. Default 1 retry. */
  readonly retries?: number
  /** Deflate each entry (`true`, the default) or store it without compression (`false`). */
  readonly compress?: boolean
  /** Optional transform applied to downloaded bytes before writing to the archive. */
  readonly transform?: (bytes: Uint8Array, entry: ZipUrlEntry, signal: AbortSignal) => Promise<Uint8Array> | Uint8Array
  /** Called after each entry finishes or fails. */
  readonly onProgress?: (progress: ZipFromUrlsProgress) => void | Promise<void>
  readonly signal?: AbortSignal
}

/** An entry that was not written: its name and URL as given, and why it failed. */
export interface ZipFromUrlsFailure {
  readonly name: string
  readonly url: string
  readonly error: string
}

/** Entries written to the archive, and the ones that were skipped with their reasons. */
export interface ZipFromUrlsResult {
  readonly written: number
  readonly failed: readonly ZipFromUrlsFailure[]
}

/**
 * One archive entry name from its parts: joined with `/`, with backslashes turned into `/`, `..` and empty
 * segments removed, a leading `/` dropped, control characters and Windows-invalid characters removed, each part
 * capped at 120 characters, and a duplicate given ` (2)`, ` (3)`, … before its extension.
 */
export function zipEntryName(...parts: readonly string[]): string {
  const cleaned = parts
    .flatMap((part) => part.replaceAll('\\', '/').split('/'))
    .map((segment) => segment.replace(CONTROL, '').replace(WINDOWS_INVALID, '').trim())
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .map((segment) => segment.slice(0, MAX_PART))
  return cleaned.join('/')
}

/** Makes a name unique among `taken`: `photo.jpg`, `photo (2).jpg`, `photo (3).jpg`, … */
function unique(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name
  const slash = name.lastIndexOf('/')
  const dot = name.lastIndexOf('.')
  const hasExtension = dot > slash + 1
  const stem = hasExtension ? name.slice(0, dot) : name
  const extension = hasExtension ? name.slice(dot) : ''
  for (let counter = 2; ; counter++) {
    const candidate = `${stem} (${counter})${extension}`
    if (!taken.has(candidate)) return candidate
  }
}

class Oversized extends Error {}
class Retryable extends Error {}

/** One download, with its body read against `maxBytes`. Throws `Retryable` for what a second try may fix. */
async function download(url: string, options: ZipFromUrlsOptions, signal: AbortSignal): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  let response: Response
  try {
    response = await options.fetch(url, { signal })
  } catch (error) {
    if (signal.aborted) throw error
    throw new Retryable(error instanceof Error ? error.message : 'The request failed.')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    const message = `HTTP ${response.status}`
    throw response.status === 429 || response.status >= 500 ? new Retryable(message) : new Error(message)
  }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new Oversized(`The file is larger than ${maxBytes} bytes.`)
  }
  const reader = response.body?.getReader()
  if (reader === undefined) throw new Error('The response has no body.')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new Oversized(`The file is larger than ${maxBytes} bytes.`)
    }
    chunks.push(value)
  }
  signal.throwIfAborted()
  return Buffer.concat(chunks)
}

/** `download` with a per-request timeout and the retries, waiting a little longer each time. */
async function fetchWithRetry(url: string, options: ZipFromUrlsOptions, signal: AbortSignal): Promise<Uint8Array> {
  const retries = options.retries ?? 1
  for (let attempt = 0; ; attempt++) {
    const request = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)])
    try {
      return await download(url, options, request)
    } catch (error) {
      if (!(error instanceof Retryable) || attempt >= retries || signal.aborted) throw error
      await new Promise((resolve) => setTimeout(resolve, DEFAULT_RETRY_DELAY_MS * (attempt + 1)))
    }
  }
}

/** Only http and https; anything else (file:, data:, javascript:, …) is refused per entry. */
function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Writes each `{ name, url }` to a ZIP at `file` (or any `Writable`). Downloads run `concurrency` at a time and
 * each finished body goes straight into the archive. A failed entry (a non-web URL, a 404, an oversized file, a
 * timeout) is listed in `failed` with its name, URL and reason, and no entry is written for it.
 */
export async function zipFromUrls(
  file: string | Writable,
  entries: AsyncIterable<ZipUrlEntry> | Iterable<ZipUrlEntry>,
  options: ZipFromUrlsOptions,
): Promise<ZipFromUrlsResult> {
  const signal = options.signal ?? new AbortController().signal
  const checkSignal = (): void => {
    if (signal.aborted) throw new FactoriaError('FCT_E133', 'The ZIP write was cancelled.', { cause: signal.reason })
  }
  checkSignal()
  const stream = typeof file === 'string' ? createWriteStream(file) : file
  const zip = new ZipWriter(stream)
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY)
  const entryOptions = options.compress === undefined ? undefined : { compress: options.compress }
  const knownTotal = Array.isArray(entries) ? entries.length : entries instanceof Set ? entries.size : undefined
  const taken = new Set<string>()
  const failed: ZipFromUrlsFailure[] = []
  let written = 0
  let seen = 0
  let outputError: unknown
  // Downloads wait their turn; the archive takes one entry at a time, in the order they finish.
  let writing: Promise<void> = Promise.resolve()
  const progress = async (): Promise<void> => {
    await options.onProgress?.({ done: written + failed.length, failed: failed.length, total: knownTotal ?? seen })
  }
  // An error from ZipWriter or the output stream is an output failure, not a per-entry skip.
  const write = (name: string, body: Uint8Array): Promise<void> => {
    writing = writing.then(async () => {
      checkSignal()
      const sink = await zip.openEntry(name, entryOptions)
      await sink.write(body)
      await sink.close()
      written += 1
      await progress()
    })
    writing.catch((error) => {
      outputError ??= error
    })
    return writing
  }
  const running = new Set<Promise<void>>()
  const start = async (entry: ZipUrlEntry): Promise<void> => {
    const name = zipEntryName(entry.name)
    const fail = async (error: unknown): Promise<void> => {
      failed.push({ name: entry.name, url: entry.url, error: error instanceof Error ? error.message : String(error) })
      await progress()
    }
    if (name === '') return fail(new Error('The entry name is empty after cleaning.'))
    if (!isWebUrl(entry.url)) return fail(new Error('Only http and https URLs can be downloaded.'))
    let body: Uint8Array
    try {
      const downloaded = await fetchWithRetry(entry.url, options, signal)
      checkSignal()
      body = options.transform === undefined ? downloaded : await options.transform(downloaded, entry, signal)
      checkSignal()
    } catch (error) {
      if (signal.aborted) return
      return fail(error)
    }
    if (outputError !== undefined || signal.aborted) return
    const final = unique(name, taken)
    taken.add(final)
    await write(final, body)
  }
  try {
    for await (const entry of entries) {
      checkSignal()
      if (outputError !== undefined) throw outputError
      seen += 1
      if (running.size >= concurrency) await Promise.race(running)
      checkSignal()
      if (outputError !== undefined) throw outputError
      const task: Promise<void> = start(entry).finally(() => running.delete(task))
      running.add(task)
    }
    await Promise.all(running)
    await writing
    checkSignal()
    await zip.close()
    return { written, failed }
  } catch (error) {
    await Promise.allSettled(running)
    await writing.catch(() => undefined)
    zip.abort(error)
    if (typeof file === 'string') {
      if (!stream.closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 100)
          stream.once('close', () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      await unlink(file).catch(() => undefined)
    }
    throw error
  }
}
