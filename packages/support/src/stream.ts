/**
 * Stream helpers on the web `ReadableStream` and Node's stream module: collecting, splitting, teeing with a limit
 * and enforcing a byte cap on an untrusted response.
 */

/** Gathers a stream to one `Uint8Array`. `maxBytes` refuses a stream that grows past it, so an untrusted response cannot exhaust memory. */
export async function collectBytes(stream: ReadableStream<Uint8Array>, options: { readonly maxBytes?: number } = {}): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done === true) break
      total += value.byteLength
      if (options.maxBytes !== undefined && total > options.maxBytes) {
        throw new RangeError(`The stream is larger than ${options.maxBytes} bytes.`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Gathers a stream to text in the given encoding. `maxBytes` is enforced while reading. */
export async function collectText(stream: ReadableStream<Uint8Array>, options: { readonly maxBytes?: number; readonly encoding?: string } = {}): Promise<string> {
  const bytes = await collectBytes(stream, options)
  return new TextDecoder(options.encoding ?? 'utf-8').decode(bytes)
}

/** Converts a Node `Readable` or an async iterable into a web `ReadableStream`, so the same code path reads both. */
export function toWebStream(source: NodeJS.ReadableStream | AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterable: AsyncIterable<Uint8Array> = typeof (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function'
    ? (source as AsyncIterable<Uint8Array>)
    : (ReadableFrom(source as NodeJS.ReadableStream))
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const chunk of iterable) controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)
        controller.close()
      } catch (error) {
        controller.error(error)
      }
    },
  })
}

function ReadableFrom(stream: NodeJS.ReadableStream): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
        yield typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk
      }
    },
  }
}

/**
 * Sends `source` through `transform` while also returning a copy of the original bytes, so a caller can hash or
 * inspect what it passed on without buffering it twice. Both must be read.
 */
export function teeTransform(source: ReadableStream<Uint8Array>, transform: (stream: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>): [ReadableStream<Uint8Array>, ReadableStream<Uint8Array>] {
  const [a, b] = source.tee()
  return [transform(a), b]
}

/** A `TransformStream` that passes bytes through unchanged while counting them, so a cap can be enforced mid-stream. */
export function countingStream(limit?: number): { stream: TransformStream<Uint8Array, Uint8Array>; readonly bytes: number } {
  const state = { bytes: 0 }
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      state.bytes += chunk.byteLength
      if (limit !== undefined && state.bytes > limit) {
        controller.error(new RangeError(`The stream is larger than ${limit} bytes.`))
        return
      }
      controller.enqueue(chunk)
    },
  })
  return {
    stream,
    get bytes() {
      return state.bytes
    },
  }
}
