import type { TracingChannel } from 'node:diagnostics_channel'
import { performance } from 'node:perf_hooks'
import { currentSpan } from './context.ts'
import { newSpanId, newTraceId } from './traceparent.ts'
import type { SpanContext } from './traceparent.ts'

/** The OpenTelemetry span kinds this package emits. */
export type SpanKind = 'internal' | 'server' | 'client' | 'consumer'

/** Attribute values as OTLP accepts them; absent values are left out, never sent as null. */
export type SpanAttributes = Record<string, string | number | boolean>

/** A finished or running span. It is also the SpanContext that child operations read. */
export interface Span extends SpanContext {
  readonly parentSpanId: string | undefined
  readonly kind: SpanKind
  name: string
  readonly startUnixNs: bigint
  readonly startedAt: number
  durationMs: number
  readonly attributes: SpanAttributes
  error: string | undefined
}

/** How one tracing channel becomes spans and metrics. The context object is the one the publisher passes. */
export interface ChannelRule {
  readonly kind: SpanKind
  /** Span name, known when the operation starts. Never contains query text or request paths with ids. */
  readonly name: (context: object) => string
  /** Attributes known when the operation starts. */
  readonly attributes: (context: object) => SpanAttributes
  /** A parent from outside the process, e.g. an incoming `traceparent`. Falls back to the active span. */
  readonly remoteParent?: ((context: object) => SpanContext | undefined) | undefined
  /** Adds what is only known at the end (route, status code, error). */
  readonly finish?: ((span: Span, context: object) => void) | undefined
  readonly onStart?: ((span: Span) => void) | undefined
  readonly onEnd?: ((span: Span) => void) | undefined
}

/**
 * Binds one tracing channel to spans: `start` opens a span as the active one for the traced work,
 * `error` marks it, and `asyncEnd` closes it and hands it to `onSpan`. Returns the unbinder.
 */
export function instrument(
  channel: TracingChannel,
  rule: ChannelRule,
  sampleRatio: number,
  onSpan: (span: Span) => void,
): () => void {
  const open = new WeakMap<object, Span>()

  const begin = (context: object): Span => {
    const parent = rule.remoteParent?.(context) ?? currentSpan.getStore()
    const span: Span = {
      traceId: parent?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      parentSpanId: parent?.spanId,
      // A child follows its parent's decision; only a root span samples at random.
      sampled: parent === undefined ? Math.random() < sampleRatio : parent.sampled,
      tracestate: parent?.tracestate,
      kind: rule.kind,
      name: rule.name(context),
      startUnixNs: BigInt(Date.now()) * 1_000_000n,
      startedAt: performance.now(),
      durationMs: 0,
      attributes: rule.attributes(context),
      error: undefined,
    }
    open.set(context, span)
    rule.onStart?.(span)
    return span
  }

  const onError = (message: unknown): void => {
    if (typeof message !== 'object' || message === null) return
    const span = open.get(message)
    if (span === undefined) return
    span.error = errorType((message as { readonly error?: unknown }).error)
  }

  const onEnd = (message: unknown): void => {
    if (typeof message !== 'object' || message === null) return
    const span = open.get(message)
    if (span === undefined) return
    open.delete(message)
    span.durationMs = performance.now() - span.startedAt
    rule.finish?.(span, message)
    rule.onEnd?.(span)
    onSpan(span)
  }

  channel.start.bindStore(currentSpan, (context) => begin(context as object))
  channel.error.subscribe(onError)
  channel.asyncEnd.subscribe(onEnd)
  return () => {
    channel.start.unbindStore(currentSpan)
    channel.error.unsubscribe(onError)
    channel.asyncEnd.unsubscribe(onEnd)
  }
}

/** A short, non-sensitive error type: the error's `code` (e.g. `FCT_E040`) or its class name, never its message. */
export function errorType(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  return error instanceof Error ? error.name : 'Error'
}
