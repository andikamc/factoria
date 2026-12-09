import { randomBytes } from 'node:crypto'

/** The identity of a span, as carried by the current async context or by a W3C `traceparent` header. */
export interface SpanContext {
  readonly traceId: string
  readonly spanId: string
  readonly sampled: boolean
  readonly tracestate?: string | undefined
}

/** `version-traceid-parentid-flags`, lowercase hex; a future version may append `-` and more fields. */
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/
const ZERO_TRACE_ID = '0'.repeat(32)
const ZERO_SPAN_ID = '0'.repeat(16)
/** W3C Trace Context allows at most 512 characters of tracestate; longer values are dropped. */
const MAX_TRACESTATE = 512

/** A new random 16-byte trace id, lowercase hex. */
export function newTraceId(): string {
  return randomBytes(16).toString('hex')
}

/** A new random 8-byte span id, lowercase hex. */
export function newSpanId(): string {
  return randomBytes(8).toString('hex')
}

/**
 * Parses a W3C `traceparent` header. A malformed, all-zero or version `ff` value yields `undefined`,
 * so the caller starts a new trace instead; `tracestate` is kept only alongside a valid `traceparent`.
 */
export function parseTraceparent(value: string | null | undefined, tracestate?: string | null): SpanContext | undefined {
  if (value === null || value === undefined) return undefined
  const match = TRACEPARENT.exec(value)
  if (match === null) return undefined
  const version = match[1]
  const traceId = match[2]
  const spanId = match[3]
  const flags = match[4]
  if (version === undefined || traceId === undefined || spanId === undefined || flags === undefined) return undefined
  if (version === 'ff') return undefined
  // Version 00 has exactly four fields; later versions may append more after another `-`.
  if (version === '00' && value.length !== 55) return undefined
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return undefined
  const state = typeof tracestate === 'string' && tracestate.length <= MAX_TRACESTATE ? tracestate : undefined
  return {
    traceId,
    spanId,
    sampled: (Number.parseInt(flags, 16) & 1) === 1,
    tracestate: state,
  }
}

/** Formats a span context as a version-00 `traceparent` header value. */
export function formatTraceparent(span: SpanContext): string {
  return `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`
}
