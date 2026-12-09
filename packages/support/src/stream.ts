/**
 * Byte-capped stream helpers. Every helper counts real bytes, so a lying `Content-Length` or a chunked body is held to
 * the same cap. Dependency-free: `node:` built-ins only. Errors are plain `Error`s with a `code` property.
 */

export interface LimitOptions {
  /** Builds the error raised when the cap is exceeded. Defaults to an `Error` with code `ELIMIT`. */
  readonly error?: () => Error
}

export interface ReadBytesOptions extends LimitOptions {
  /** Refuses (and cancels the source) as soon as more bytes arrive than this. Without it nothing is capped. */
  readonly maxBytes?: number
  /** Rejects with `signal.reason` and cancels the source when aborted. */
  readonly signal?: AbortSignal
}

const noop = (): void => {}

function checkLimit(maxBytes: number): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`maxBytes must be a positive safe integer, got ${maxBytes}.`)
  }
  return maxBytes
}

function overLimit(limit: number, error?: () => Error): Error {
  if (error !== undefined) return error()
  return Object.assign(new Error(`The stream is larger than the ${limit} byte limit.`), { code: 'ELIMIT', limit })
}

/**
 * Passes chunks through and errors the returned stream as soon as the running total exceeds `maxBytes`; the source is
 * cancelled at that point. Exactly `maxBytes` passes. Pull-based: the source is read only when the consumer reads, and
 * cancelling the returned stream cancels the source.
 */
export function limitBytes(source: ReadableStream<Uint8Array>, maxBytes: number, options: LimitOptions = {}): ReadableStream<Uint8Array> {
  const limit = checkLimit(maxBytes)
  const reader = source.getReader()
  let total = 0
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        total += value.byteLength
        if (total > limit) {
          const error = overLimit(limit, options.error)
          await reader.cancel(error).catch(noop)
          controller.error(error)
          return
        }
        controller.enqueue(value)
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  )
}

interface Pull {
  /** The next chunk, or `undefined` once the source has ended. */
  next(): Promise<Uint8Array | undefined>
  cancel(reason: unknown): Promise<unknown>
}

function openSource(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): Pull {
  if ('getReader' in source) {
    const reader = source.getReader()
    return {
      next: () => reader.read().then((result) => (result.done ? undefined : result.value)),
      cancel: (reason) => reader.cancel(reason),
    }
  }
  const iterator = source[Symbol.asyncIterator]()
  return {
    next: () => iterator.next().then((result) => (result.done ? undefined : result.value)),
    cancel: (reason) => Promise.resolve(iterator.return?.(reason)),
  }
}

/** An abort promise that rejects with `signal.reason`, so a read still pending on abort can be raced against it. */
function watchAbort(signal: AbortSignal): { aborted: Promise<never>; stop: () => void } {
  let reject!: (reason: unknown) => void
  const aborted = new Promise<never>((_, rejectPromise) => {
    reject = rejectPromise
  })
  aborted.catch(noop)
  const onAbort = (): void => reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  return { aborted, stop: () => signal.removeEventListener('abort', onAbort) }
}

/**
 * Collects the whole source into one `Uint8Array`. Refuses as soon as the total exceeds `maxBytes` and rejects with
 * `signal.reason` when aborted; either way the source is cancelled. Accepts a web stream, an async iterable or a Node
 * `Readable`.
 */
export async function readBytes(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, options: ReadBytesOptions = {}): Promise<Uint8Array> {
  const limit = options.maxBytes === undefined ? undefined : checkLimit(options.maxBytes)
  const signal = options.signal
  const pull = openSource(source)
  if (signal?.aborted === true) {
    void pull.cancel(signal.reason).catch(noop)
    throw signal.reason
  }
  const watch = signal === undefined ? undefined : watchAbort(signal)
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = pull.next()
      const value = watch === undefined ? await next : await Promise.race([next, watch.aborted])
      if (value === undefined) break
      total += value.byteLength
      if (limit !== undefined && total > limit) throw overLimit(limit, options.error)
      chunks.push(value)
    }
  } catch (error) {
    // Not awaited: an async iterator with a read still pending would only settle once that read does.
    void pull.cancel(error).catch(noop)
    throw error
  } finally {
    watch?.stop()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** `readBytes` decoded as UTF-8 with a fatal decoder, as http's body parser does. Invalid UTF-8 is `EUTF8`. */
export async function readText(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, options: ReadBytesOptions = {}): Promise<string> {
  const bytes = await readBytes(source, options)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw Object.assign(new Error('The body is not valid UTF-8.', { cause: error }), { code: 'EUTF8' })
  }
}

/**
 * Checks a declared `Content-Length` against `maxBytes` before any byte is read. Over the cap throws the limit error
 * (`ELIMIT`, or `options.error`). A malformed value throws `EHEADER`: the same rule as http's `checkContentLength`,
 * which takes `Number(header)` and needs a non-negative integer. Repeated headers are joined by `Headers.get`, so
 * `5, 6` and `5, 5` are both malformed.
 */
export function assertContentLength(headers: Headers, maxBytes: number, options: LimitOptions = {}): void {
  const limit = checkLimit(maxBytes)
  const header = headers.get('content-length')
  if (header === null) return
  const length = Number(header)
  if (!Number.isInteger(length) || length < 0) {
    throw Object.assign(new Error('The Content-Length header is not a valid number.'), { code: 'EHEADER' })
  }
  if (length > limit) throw overLimit(limit, options.error)
}
