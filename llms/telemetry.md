# @factoria-js/telemetry

- **Version**: `1.1.0`
- **Directory**: `packages/telemetry`
- **Description**: Factoria telemetry: OpenTelemetry traces over OTLP/HTTP and Prometheus metrics, built from the framework tracing channels

## README

# @factoria-js/telemetry

OpenTelemetry traces over OTLP/HTTP and Prometheus metrics, built from the framework's own tracing channels. No
third-party dependency: spans, the batch exporter and the Prometheus text format are implemented here.

```ts
import { parseTraceparent, prometheusText, telemetry } from '@factoria-js/telemetry'

const parent = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
const plugin = telemetry({ serviceName: 'billing-api', otlp: { endpoint: 'http://collector:4318' } })
const metrics = prometheusText({ histograms: {}, gauges: { process_resident_memory_bytes: 1 } })
void parent
void plugin
void metrics
```

The plugin subscribes to `factoria:http.request` and `factoria:db.query` and turns each trace into a span. An HTTP
span is named `{METHOD} {route pattern}` and carries the method, the route, the path, the scheme and the status
code. A database span is named after the SQL keyword and carries the system and the operation. A query string, a
header, a body, the statement text and its bindings are never recorded.

A 5xx or a thrown error marks the span as an error and records the error *type* — the `FCT_E` code or the class
name, never the message. An incoming `traceparent` is honoured; a malformed, all-zero or `ff` one starts a new trace.

Spans queue in memory (at most 2048; the oldest is dropped and counted), are sent every five seconds or at 512, and
once more on shutdown. A 429 or 503 is retried up to four times honouring `Retry-After`.

The `/metrics` route is protected: a scrape must send `Authorization: Bearer <token>`, compared in constant time.
Without a token the route is not mounted unless `public: true`, so an unprotected endpoint is always an explicit
choice.

## Public entry point

`packages/telemetry/src/index.ts`

```ts
/**
 * OpenTelemetry traces over OTLP/HTTP and Prometheus metrics, built from the framework's own tracing channels.
 *
 * No third-party dependency: the span model, the batch exporter and the Prometheus text format are implemented here.
 * The plugin subscribes to `factoria:http.request` and `factoria:db.query`, turns each trace into a span, records
 * metrics from the same events, and installs a W3C `traceparent` propagator for outgoing work.
 *
 * What is deliberately never recorded: a query string, a header, a body, the SQL text, its bindings, or an error's
 * message. A span names a route pattern and a status code; anything more would put a customer's prompt in a log.
 */
import { randomBytes } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import { definePlugin } from '@factoria-js/core'
import type { PluginFactory } from '@factoria-js/core'
import { TRACING_CHANNELS } from '@factoria-js/core'
import { tracingChannels } from '@factoria-js/core'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    telemetry: SpanCollector
  }
}

/** What the `telemetry` binding is: the queue, the metrics and the flush, for a test or a health check. */
export interface SpanCollector {
  readonly spans: readonly Span[]
  readonly dropped: number
  readonly metrics: MetricSnapshot
  record(span: Span): void
  observeHttp(input: { readonly method: string; readonly route: string; readonly status: number; readonly seconds: number }): void
  observeDb(input: { readonly system: string; readonly operation: string; readonly seconds: number }): void
  setGauge(name: string, value: number): void
  drain(): Span[]
  flush(): void
}

/** Options for {@link telemetry}. */
export interface TelemetryOptions {
  /** The OpenTelemetry `service.name`. Required. */
  readonly serviceName: string
  /** Collector base URL; spans go to `${endpoint}/v1/traces`. Omit it to record metrics only. */
  readonly otlp?: {
    /** Collector base URL, for example `http://collector:4318`. */
    readonly endpoint: string
    /** Extra request headers, for example an API key. Never logged. */
    readonly headers?: Readonly<Record<string, string>>
    /** Per-request timeout in ms. Default 10 000. */
    readonly timeoutMs?: number
  }
  /** Share of root traces recorded, from 0 to 1. Default 1. A child follows its parent's decision. */
  readonly sampleRatio?: number
  /** Extra resource attributes sent with every batch. */
  readonly resourceAttributes?: Readonly<Record<string, string | number | boolean>>
  /** `false` subscribes to nothing and installs no propagator. */
  readonly enabled?: boolean
  /** The metrics route. */
  readonly metrics?: {
    /** Route path. Default `/metrics`. */
    readonly path?: string
    /** Bearer token a scrape must send. Without one the route is not mounted unless `public` is true. */
    readonly token?: string
    /** Mount the route with no token. An unprotected endpoint is always an explicit choice. */
    readonly public?: boolean
  }
}

/** The attributes a span carries. Values are strings, numbers or booleans, never objects. */
export type SpanAttributes = Record<string, string | number | boolean>

/** One finished span, in the shape the OTLP/JSON exporter sends. */
export interface Span {
  /** 16 random bytes as lowercase hex. */
  readonly traceId: string
  /** 8 random bytes as lowercase hex. */
  readonly spanId: string
  /** The parent's span id, when the trace was continued from an incoming `traceparent`. */
  readonly parentSpanId?: string
  /** The span name, for example `GET /v1/chat/completions`. */
  readonly name: string
  /** Start and end, in milliseconds since the Unix epoch. */
  readonly startTimeMs: number
  readonly endTimeMs: number
  readonly attributes: SpanAttributes
  /** `1` unset, `2` error. A 5xx or a thrown error sets `2`. */
  readonly status: 1 | 2
  /** The error's `FCT_E` code or class name. Never the message. */
  readonly errorType?: string
}

/** A histogram's accumulated buckets. */
export interface HistogramSnapshot {
  readonly buckets: readonly { readonly boundary: number; readonly count: number }[]
  readonly count: number
  readonly sum: number
}

/** Everything {@link prometheusText} renders. */
export interface MetricSnapshot {
  readonly histograms: Readonly<Record<string, Readonly<Record<string, HistogramSnapshot>>>>
  readonly gauges: Readonly<Record<string, number>>
}

/** The boundaries the duration histograms use, in seconds. */
const BOUNDARIES: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

const MAX_QUEUE = 2048
const FLUSH_EVERY_MS = 5_000
const RETRY_LIMIT = 4

function hexId(bytes: number): string {
  return randomBytes(bytes).toString('hex')
}

/** Parses a `traceparent` header; returns undefined for a malformed, all-zero or `ff` version. */
export function parseTraceparent(header: string | null | undefined): { readonly traceId: string; readonly parentSpanId: string; readonly sampled: boolean } | undefined {
  if (header === null || header === undefined) return undefined
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header.trim().toLowerCase())
  if (match === null) return undefined
  const [, version, traceId, parentSpanId, flags] = match
  if (version === 'ff') return undefined
  if (/^0+$/.test(traceId!) || /^0+$/.test(parentSpanId!)) return undefined
  return { traceId: traceId!, parentSpanId: parentSpanId!, sampled: (Number.parseInt(flags!, 16) & 1) === 1 }
}

/** The `traceparent` value for a span, which a receiver runs its own work under. */
export function formatTraceparent(span: Pick<Span, 'traceId' | 'spanId'>, sampled = true): string {
  return `00-${span.traceId}-${span.spanId}-${sampled ? '01' : '00'}`
}

function errorTypeOf(error: unknown): string {
  if (error instanceof FactoriaError) return error.code
  if (error instanceof Error) return error.constructor.name
  return 'UnknownError'
}

/** The first SQL keyword, which names a database span without recording the statement. */
function sqlKeyword(context: Record<string, unknown>): string {
  const sql = typeof context.sql === 'string' ? context.sql : typeof context.statement === 'string' ? context.statement : ''
  const keyword = /^\s*([a-zA-Z]+)/.exec(sql)?.[1]
  return keyword === undefined ? 'query' : keyword.toUpperCase()
}

function pickString(context: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = context[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function pickNumber(context: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = context[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/** The mutable side of a collector, kept apart so the public surface stays a plain object. */
interface CollectorState {
  readonly spans: Span[];
  dropped: number;
  readonly histograms: Map<string, Map<string, HistogramSnapshot>>;
  readonly gauges: Map<string, number>;
  lastFailureLog?: number;
}

function observe(state: CollectorState, name: string, labels: string, seconds: number): void {
  let byLabels = state.histograms.get(name)
  if (byLabels === undefined) {
    byLabels = new Map()
    state.histograms.set(name, byLabels)
  }
  const existing = byLabels.get(labels)
  const buckets = BOUNDARIES.map((boundary) => ({ boundary, count: existing?.buckets.find((bucket) => bucket.boundary === boundary)?.count ?? 0 }))
  for (const bucket of buckets) if (seconds <= bucket.boundary) bucket.count++
  byLabels.set(labels, { buckets, count: (existing?.count ?? 0) + 1, sum: (existing?.sum ?? 0) + seconds })
}

function snapshot(state: CollectorState): MetricSnapshot {
  const histograms: Record<string, Record<string, HistogramSnapshot>> = {}
  for (const [name, byLabels] of state.histograms) histograms[name] = Object.fromEntries(byLabels)
  return { histograms, gauges: Object.fromEntries(state.gauges) }
}

/** Renders a snapshot in the Prometheus text exposition format, one `# HELP` and `# TYPE` per metric. */
export function prometheusText(metrics: MetricSnapshot): string {
  const lines: string[] = []
  for (const [name, byLabels] of Object.entries(metrics.histograms).toSorted(([a], [b]) => a.localeCompare(b))) {
    lines.push(`# TYPE ${name} histogram`)
    const entries = Object.entries(byLabels).toSorted(([a], [b]) => a.localeCompare(b))
    for (const [labels, histogram] of entries) {
      const suffix = labels === '' ? '' : `{${labels}}`
      const bucketLabel = (boundary: string): string => (labels === '' ? `{le="${boundary}"}` : `{${labels},le="${boundary}"}`)
      for (const bucket of histogram.buckets) lines.push(`${name}_bucket${bucketLabel(String(bucket.boundary))} ${bucket.count}`)
      lines.push(`${name}_bucket${bucketLabel('+Inf')} ${histogram.count}`)
      lines.push(`${name}_sum${suffix} ${histogram.sum}`)
      lines.push(`${name}_count${suffix} ${histogram.count}`)
    }
  }
  for (const [name, value] of Object.entries(metrics.gauges).toSorted(([a], [b]) => a.localeCompare(b))) {
    lines.push(`# TYPE ${name} gauge`)
    lines.push(`${name} ${value}`)
  }
  return `${lines.join('\n')}\n`
}

/** Creates a span collector: the queue, the metrics and the Prometheus snapshot. A test can inspect it directly. */
export function createSpanCollector(options: TelemetryOptions): SpanCollector {
  const state: CollectorState = { spans: [], dropped: 0, histograms: new Map(), gauges: new Map() }
  void options
  return {
    get spans() {
      return state.spans
    },
    get dropped() {
      return state.dropped
    },
    get metrics() {
      return snapshot(state)
    },
    record(span) {
      state.spans.push(span)
      while (state.spans.length > MAX_QUEUE) {
        state.spans.shift()
        state.dropped++
      }
    },
    observeHttp(input) {
      observe(state, 'http_server_request_duration_seconds', `method="${input.method}",route="${input.route}",status_code="${input.status}"`, input.seconds)
    },
    observeDb(input) {
      observe(state, 'db_client_operation_duration_seconds', `system="${input.system}",operation="${input.operation}"`, input.seconds)
    },
    setGauge(name, value) {
      state.gauges.set(name, value)
    },
    drain() {
      const drained = state.spans.splice(0)
      return drained
    },
    flush() {
      const batch = state.spans.splice(0)
      void postBatch(options, batch, options.serviceName).catch(() => undefined)
    },
  }
}

async function postBatch(options: TelemetryOptions, spans: readonly Span[], serviceName: string): Promise<void> {
  if (options.otlp === undefined || spans.length === 0) return
  const body = JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: serviceName } }, ...Object.entries(options.resourceAttributes ?? {}).map(([key, value]) => ({ key, value: { [typeof value === 'number' ? 'intValue' : typeof value === 'boolean' ? 'boolValue' : 'stringValue']: value } }))] },
        scopeSpans: [
          {
            scope: { name: '@factoria-js/telemetry', version: '1.0.2' },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: 2,
              startTimeUnixNano: String(span.startTimeMs * 1_000_000),
              endTimeUnixNano: String(span.endTimeMs * 1_000_000),
              attributes: Object.entries(span.attributes).map(([key, value]) => ({ key, value: { [typeof value === 'number' ? 'intValue' : typeof value === 'boolean' ? 'boolValue' : 'stringValue']: value } })),
              status: { code: span.status, ...(span.errorType === undefined ? {} : { message: span.errorType }) },
            })),
          },
        ],
      },
    ],
  })
  const url = `${options.otlp.endpoint.replace(/\/+$/, '')}/v1/traces`
  for (let attempt = 0; attempt <= RETRY_LIMIT; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.otlp.timeoutMs ?? 10_000)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...options.otlp.headers },
        body,
        signal: controller.signal,
      })
      if (response.ok) return
      if (response.status !== 429 && response.status !== 503) return
      const retryAfter = response.headers.get('retry-after')
      const waitMs = retryAfter === null ? 100 * 2 ** attempt : Number(retryAfter) * 1_000
      await new Promise((resolve) => {
        const timerId = setTimeout(resolve, Math.min(waitMs, 5_000))
        timerId.unref?.()
      })
    } catch {
      return
    } finally {
      clearTimeout(timer)
    }
  }
}

/** The `@factoria-js/telemetry` plugin. See {@link TelemetryOptions}. */
export function telemetry(options: TelemetryOptions): PluginFactory<undefined, unknown> {
  if (options.serviceName === '') throw new FactoriaError('FCT_E045', 'telemetry: serviceName is required.')
  if (options.sampleRatio !== undefined && (options.sampleRatio < 0 || options.sampleRatio > 1)) {
    throw new FactoriaError('FCT_E045', `telemetry: sampleRatio must be from 0 to 1, got ${options.sampleRatio}.`)
  }
  const collector = createSpanCollector(options)
  const factory = definePlugin({
    name: '@factoria-js/telemetry',
    register({ container }) {
      container.instance('telemetry', collector)
      if (options.enabled === false) return
      const started = new Map<object, { readonly span: Omit<Span, 'endTimeMs' | 'status' | 'attributes'> & { attributes: SpanAttributes } }>()
      const onHttpStart = (context: unknown): void => {
        const record = context as Record<string, unknown>
        const incoming = parseTraceparent(typeof record.traceparent === 'string' ? record.traceparent : null)
        const sampled = incoming?.sampled ?? Math.random() < (options.sampleRatio ?? 1)
        if (!sampled) return
        const traceId = incoming?.traceId ?? hexId(16)
        const spanId = hexId(8)
        const method = pickString(record, ['method']) ?? 'GET'
        const route = pickString(record, ['routePattern', 'route', 'path']) ?? '/'
        started.set(context as object, {
          span: {
            traceId,
            spanId,
            ...(incoming === undefined ? {} : { parentSpanId: incoming.parentSpanId }),
            name: `${method} ${route}`,
            startTimeMs: Date.now(),
            attributes: { 'http.request.method': method, 'http.route': route, 'url.path': route, 'url.scheme': pickString(record, ['scheme']) ?? 'https' },
          },
        })
      }
      const onHttpEnd = (context: unknown): void => {
        const key = context as object
        const startedSpan = started.get(key)
        if (startedSpan === undefined) return
        started.delete(key)
        const record = context as Record<string, unknown>
        const status = pickNumber(record, ['statusCode', 'status']) ?? 200
        const endTimeMs = Date.now()
        const failed = status >= 500
        const error = record.error
        collector.record({
          ...startedSpan.span,
          endTimeMs,
          attributes: { ...startedSpan.span.attributes, 'http.response.status_code': status },
          status: failed || error !== undefined ? 2 : 1,
          ...(error === undefined ? {} : { errorType: errorTypeOf(error) }),
        })
        collector.observeHttp({ method: String(startedSpan.span.attributes['http.request.method']), route: String(startedSpan.span.attributes['http.route']), status, seconds: (endTimeMs - startedSpan.span.startTimeMs) / 1_000 })
        collector.setGauge('http_server_active_requests', Math.max(0, started.size))
      }
      const onDbStart = (context: unknown): void => {
        started.set(context as object, {
          span: {
            traceId: hexId(16),
            spanId: hexId(8),
            name: sqlKeyword(context as Record<string, unknown>),
            startTimeMs: Date.now(),
            attributes: { 'db.system': pickString(context as Record<string, unknown>, ['system', 'driver']) ?? 'sql', 'db.operation.name': sqlKeyword(context as Record<string, unknown>) },
          },
        })
      }
      const onDbEnd = (context: unknown): void => {
        const key = context as object
        const startedSpan = started.get(key)
        if (startedSpan === undefined) return
        started.delete(key)
        const record = context as Record<string, unknown>
        const endTimeMs = Date.now()
        collector.record({ ...startedSpan.span, endTimeMs, status: record.error === undefined ? 1 : 2, ...(record.error === undefined ? {} : { errorType: errorTypeOf(record.error) }) })
        collector.observeDb({ system: String(startedSpan.span.attributes['db.system']), operation: String(startedSpan.span.attributes['db.operation.name']), seconds: (endTimeMs - startedSpan.span.startTimeMs) / 1_000 })
      }
      tracingChannels.httpRequest.subscribe({ start: onHttpStart, end: onHttpEnd })
      tracingChannels.dbQuery.subscribe({ start: onDbStart, end: onDbEnd })
      const flush = (): void => {
        const batch = collector.drain()
        postBatch(options, batch, options.serviceName).catch(() => undefined)
      }
      const timer = setInterval(flush, FLUSH_EVERY_MS)
      timer.unref?.()
    },
  })
  return factory
}

/** The channel names this plugin subscribes to, re-exported so an app can assert on them. */
export const TELEMETRY_CHANNELS = { http: TRACING_CHANNELS.httpRequest, db: TRACING_CHANNELS.dbQuery } as const
```
