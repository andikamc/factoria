import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'

export interface SseEvent {
  readonly id?: string | number
  readonly event?: string
  /** Strings are sent as-is (split on newlines); other values as JSON. */
  readonly data: unknown
  /** Reconnection delay for the client, in ms. */
  readonly retry?: number
}

export interface SseOptions {
  /** A `: ping` comment line every so often keeps proxies from closing idle streams. Default 15 000. */
  readonly keepAliveMs?: number
  /** Sent once at the start as `retry:`. */
  readonly retryMs?: number
}

export type SseSource = (context: { readonly lastEventId: string | undefined; readonly signal: AbortSignal }) => AsyncIterable<SseEvent>

const encoder = new TextEncoder()

/** One event in the WHATWG `text/event-stream` format. Newlines in `id` and `event` are refused. */
export function formatSseEvent(event: SseEvent): string {
  let out = ''
  if (event.event !== undefined) {
    if (/[\r\n]/.test(event.event)) throw new TypeError('An SSE event name cannot contain a newline')
    out += `event: ${event.event}\n`
  }
  if (event.id !== undefined) {
    const id = String(event.id)
    if (/[\r\n\0]/.test(id)) throw new TypeError('An SSE id cannot contain a newline or NUL')
    out += `id: ${id}\n`
  }
  if (event.retry !== undefined) out += `retry: ${Math.max(0, Math.trunc(event.retry))}\n`
  const text = typeof event.data === 'string' ? event.data : JSON.stringify(event.data)
  for (const line of text.split(/\r\n|\r|\n/)) out += `data: ${line}\n`
  return `${out}\n`
}

/**
 * A Server-Sent Events response. The source gets the client's `Last-Event-ID`, so it can
 * resume after a reconnect, and an `AbortSignal` that fires when the client goes away.
 *
 * ```ts
 * router.get('/events', (ctx) => sse(ctx, async function* ({ lastEventId }) {
 *   for (const event of await eventsAfter(lastEventId)) yield { id: event.id, data: event }
 * }))
 * ```
 */
export function sse(ctx: HttpContext, source: SseSource, options: SseOptions = {}): Response {
  return sseResponse(ctx, source, options, [])
}

function sseResponse(ctx: HttpContext, source: SseSource, options: SseOptions, preamble: readonly string[]): Response {
  const keepAliveMs = options.keepAliveMs ?? 15_000
  const lastEventId = ctx.headers.get('last-event-id') ?? undefined
  const abort = new AbortController()
  ctx.signal.addEventListener('abort', () => abort.abort(), { once: true })
  let timer: NodeJS.Timeout | undefined
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (options.retryMs !== undefined) controller.enqueue(encoder.encode(`retry: ${options.retryMs}\n\n`))
      for (const frame of preamble) controller.enqueue(encoder.encode(frame))
      if (keepAliveMs > 0) {
        timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': ping\n\n'))
          } catch {
            clearInterval(timer)
          }
        }, keepAliveMs)
        timer.unref()
      }
      try {
        for await (const event of source({ lastEventId, signal: abort.signal })) {
          if (abort.signal.aborted) break
          controller.enqueue(encoder.encode(formatSseEvent(event)))
        }
        controller.close()
      } catch (error) {
        if (abort.signal.aborted) controller.close()
        else controller.error(error)
      } finally {
        clearInterval(timer)
      }
    },
    cancel() {
      clearInterval(timer)
      abort.abort()
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
  })
}

export interface BootstrapSseBufferOptions {
  /** Most frames held before the response is committed. Default 48. */
  readonly maxFrames?: number
  /** Most bytes held before the response is committed. Default 1 MiB. */
  readonly maxBytes?: number
}

/** Frames held back until a response is committed; see {@link createBootstrapSseBuffer}. */
export interface BootstrapSseBuffer {
  readonly frameCount: number
  readonly byteCount: number
  /** True once `commit()` or `abort()` ended the buffer. */
  readonly settled: boolean
  /** Holds one event. Throws FCT_E501 past `maxFrames` or `maxBytes`, and after the buffer settled. */
  push(event: SseEvent): void
  /** Holds one `: text` comment (a keepalive). Same limits as `push()`. */
  pushComment(text: string): void
  /** The held frames, in WHATWG `text/event-stream` text. */
  frames(): readonly string[]
  /** Drops every held frame without sending anything, so the caller can fail over to another upstream. */
  abort(): void
  /** Sends `200` now: the held frames first, then everything `source` yields, as `sse()` does. */
  commit(ctx: HttpContext, source?: SseSource, options?: SseOptions): Response
}

/**
 * Holds the first frames of an upstream SSE stream (handshake, keepalive comments) before any status
 * line is sent. An upstream that answers 200 and then streams an `overloaded` error can still be
 * abandoned with `abort()` and retried elsewhere, because the client has not seen a byte yet.
 *
 * ```ts
 * const buffer = createBootstrapSseBuffer()
 * for await (const event of upstream) {
 *   if (isOverloaded(event)) { buffer.abort(); return failover() }
 *   buffer.push(event)
 *   if (isFirstToken(event)) return buffer.commit(ctx, () => upstream)
 * }
 * ```
 */
export function createBootstrapSseBuffer(options: BootstrapSseBufferOptions = {}): BootstrapSseBuffer {
  const maxFrames = options.maxFrames ?? 48
  const maxBytes = options.maxBytes ?? 1_048_576
  if (!Number.isInteger(maxFrames) || maxFrames < 1) throw new RangeError(`maxFrames must be a positive integer, got ${String(maxFrames)}`)
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new RangeError(`maxBytes must be a positive integer, got ${String(maxBytes)}`)
  let held: string[] = []
  let bytes = 0
  let settled = false
  const hold = (frame: string): void => {
    if (settled) throw new FactoriaError('FCT_E501', 'The bootstrap SSE buffer was already committed or aborted.')
    const size = encoder.encode(frame).byteLength
    if (held.length + 1 > maxFrames) throw new FactoriaError('FCT_E501', `The bootstrap SSE buffer holds at most ${maxFrames} frames.`, { meta: { maxFrames } })
    if (bytes + size > maxBytes) throw new FactoriaError('FCT_E501', `The bootstrap SSE buffer holds at most ${maxBytes} bytes.`, { meta: { maxBytes } })
    held.push(frame)
    bytes += size
  }
  return {
    get frameCount() {
      return held.length
    },
    get byteCount() {
      return bytes
    },
    get settled() {
      return settled
    },
    push(event) {
      hold(formatSseEvent(event))
    },
    pushComment(text) {
      if (/[\r\n]/.test(text)) throw new TypeError('An SSE comment cannot contain a newline')
      hold(`: ${text}\n\n`)
    },
    frames() {
      return [...held]
    },
    abort() {
      settled = true
      held = []
      bytes = 0
    },
    commit(ctx, source, sseOptions = {}) {
      if (settled) throw new FactoriaError('FCT_E501', 'The bootstrap SSE buffer was already committed or aborted.')
      settled = true
      const preamble = held
      held = []
      bytes = 0
      return sseResponse(ctx, source ?? emptySource, sseOptions, preamble)
    },
  }
}

async function* emptySource(): AsyncIterable<SseEvent> {}
