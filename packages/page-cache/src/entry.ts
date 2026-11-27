/** What is written to the cache store: plain JSON-compatible data, safe for any store. */
export interface StoredPage {
  readonly v: 1
  readonly status: number
  readonly headers: readonly (readonly [string, string])[]
  /** The body bytes, base64 encoded. */
  readonly body: string
}

/** The outcome of reading a body under a size and time limit. */
export type BodyRead = { readonly bytes: Uint8Array } | { readonly rest: ReadableStream<Uint8Array> }

type ReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>

const TIMED_OUT = Symbol('timed out')

/** Narrows a stored value read back from the store; anything else is treated as a miss. */
export function isStoredPage(value: unknown): value is StoredPage {
  if (typeof value !== 'object' || value === null) return false
  const page = value as Partial<Record<keyof StoredPage, unknown>>
  return page.v === 1 && typeof page.status === 'number' && typeof page.body === 'string' && Array.isArray(page.headers)
}

/** Builds the stored form of a response: the allow-listed headers and the body as base64. */
export function toStoredPage(status: number, headers: Headers, kept: ReadonlySet<string>, bytes: Uint8Array): StoredPage {
  const list: (readonly [string, string])[] = []
  for (const [name, value] of headers) {
    if (kept.has(name.toLowerCase())) list.push([name.toLowerCase(), value])
  }
  return { v: 1, status, headers: list, body: Buffer.from(bytes).toString('base64') }
}

/** Replays a stored page as a new response, adding `marker` (`[name, value]`) when given. */
export function fromStoredPage(page: StoredPage, marker: readonly [string, string] | undefined): Response {
  const headers = new Headers()
  for (const [name, value] of page.headers) headers.append(name, value)
  if (marker !== undefined) headers.set(marker[0], marker[1])
  const bytes = new Uint8Array(Buffer.from(page.body, 'base64'))
  return new Response(bytes.byteLength === 0 ? null : bytes, { status: page.status, headers })
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms))
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** Waits for `promise` at most `ms`; resolves `undefined` when the time ran out. */
export async function waitFor<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  const outcome = await within(promise, ms)
  return outcome === TIMED_OUT ? undefined : outcome
}

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** A stream that replays `chunks`, then the read already in flight, then the rest of `reader`. */
function resume(chunks: readonly Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array>, inFlight: Promise<ReadResult> | undefined): ReadableStream<Uint8Array> {
  const queue = [...chunks]
  let pending = inFlight
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const first = queue.shift()
      if (first !== undefined) {
        controller.enqueue(first)
        return
      }
      const result = await (pending ?? reader.read())
      pending = undefined
      if (result.done) controller.close()
      else controller.enqueue(result.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

/**
 * Reads a whole body unless it is longer than `maxBytes` or takes longer than `timeoutMs`: then it is
 * a stream for caching purposes, and `rest` replays everything read so far followed by the remainder,
 * so the client still gets the complete response.
 */
export async function readBody(body: ReadableStream<Uint8Array>, maxBytes: number, timeoutMs: number): Promise<BodyRead> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const inFlight = reader.read()
    const result = await within(inFlight, deadline - Date.now())
    if (result === TIMED_OUT) {
      inFlight.catch(() => undefined)
      return { rest: resume(chunks, reader, inFlight) }
    }
    if (result.done) return { bytes: concat(chunks, size) }
    chunks.push(result.value)
    size += result.value.byteLength
    if (size > maxBytes) return { rest: resume(chunks, reader, undefined) }
  }
}
