import type { HttpContext } from '@factoria-js/core'
import { FactoriaError } from '@factoria-js/core'
import { sse } from './sse.ts'
import type { SseEvent } from './sse.ts'

/** Options of {@link ssePoll}. */
export interface SsePollOptions<T> {
  /** True for the value that ends the stream; it is sent first. */
  readonly isDone: (value: T) => boolean
  /** Identifies a value; an event is sent only when the key changes. Default `JSON.stringify(value)`. */
  readonly key?: (value: T) => string
  /** Wait between two reads, in ms: a finite number of at least 50. Default 1000. */
  readonly intervalMs?: number
  /** Event name of a value. Default `message`. */
  readonly event?: (value: T) => string
  /** Event id of a value, emitted as the SSE `id:` line. */
  readonly id?: (value: T) => string | number
}

/**
 * A Server-Sent Events response that polls `read(lastEventId)` and sends a value each time it changes.
 * `lastEventId` is the client's `Last-Event-ID` header so a reconnecting client can resume. A value is
 * sent as the event's data, serialised as `sse()` does. The stream ends after the value `isDone` accepts,
 * or when `read()` returns `undefined`. Aborting the request stops the wait at once and clears its timer.
 *
 * ```ts
 * router.get('/jobs/:id/events', (ctx) => ssePoll(ctx, () => jobs.find(ctx.params.id), {
 *   isDone: (job) => job.state === 'finished',
 *   key: (job) => `${job.state}:${job.progress}`,
 * }))
 * ```
 */
export function ssePoll<T>(ctx: HttpContext, read: (lastEventId: string | undefined) => Promise<T | undefined>, options: SsePollOptions<T>): Response {
  const intervalMs = options.intervalMs ?? 1000
  if (!Number.isFinite(intervalMs) || intervalMs < 50) {
    throw new FactoriaError('FCT_E045', `ssePoll: intervalMs must be a finite number of at least 50, got ${String(intervalMs)}.`)
  }
  const keyOf = options.key ?? ((value: T) => JSON.stringify(value))
  return sse(ctx, async function* ({ lastEventId, signal }) {
    let last: string | undefined
    while (!signal.aborted) {
      const value = await read(lastEventId)
      if (value === undefined || signal.aborted) return
      const key = keyOf(value)
      if (key !== last) {
        last = key
        const id = options.id?.(value)
        const event: SseEvent = {
          ...(id === undefined ? {} : { id }),
          event: options.event?.(value) ?? 'message',
          data: value,
        }
        yield event
      }
      if (options.isDone(value)) return
      await pause(intervalMs, signal)
    }
  })
}

/** Resolves after `ms`, or at once when `signal` aborts; the timer is cleared either way. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}
