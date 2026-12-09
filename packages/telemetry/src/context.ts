import { AsyncLocalStorage } from 'node:async_hooks'
import type { TracePropagator } from '@factoria-js/core'
import { formatTraceparent, parseTraceparent } from './traceparent.ts'
import type { SpanContext } from './traceparent.ts'

/** The span active in the current async context. Child spans and `inject()` read it. */
export const currentSpan = new AsyncLocalStorage<SpanContext>()

/**
 * The propagator installed into `@factoria-js/core`: `inject()` writes the active span as `traceparent`
 * (and `tracestate`), and `run()` makes a valid incoming `traceparent` the parent of `fn`.
 */
export function createPropagator(): TracePropagator {
  return {
    inject() {
      const span = currentSpan.getStore()
      if (span === undefined) return undefined
      const headers: Record<string, string> = { traceparent: formatTraceparent(span) }
      if (span.tracestate !== undefined) headers.tracestate = span.tracestate
      return headers
    },
    run<T>(carrier: Readonly<Record<string, string>>, fn: () => T): T {
      const remote = parseTraceparent(carrier.traceparent, carrier.tracestate)
      return remote === undefined ? fn() : currentSpan.run(remote, fn)
    },
  }
}
