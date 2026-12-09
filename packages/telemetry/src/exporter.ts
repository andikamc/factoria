import type { Span, SpanAttributes } from './instrument.ts'

/** Options for the OTLP/HTTP exporter. */
export interface OtlpOptions {
  /** Collector base URL, e.g. `http://collector:4318`; `/v1/traces` is appended. */
  readonly endpoint: string
  /** Extra request headers, e.g. an API key. Never logged. */
  readonly headers?: Readonly<Record<string, string>> | undefined
  /** Per-request timeout in milliseconds. Default 10 000. */
  readonly timeoutMs?: number | undefined
}

/** Something the exporter can send a batch to; tests replace `fetch` with a fake collector. */
export type Send = (url: string, init: { readonly headers: Record<string, string>; readonly body: string; readonly signal: AbortSignal }) => Promise<{ readonly status: number; readonly headers: { get(name: string): string | null } }>

const MAX_QUEUE = 2048
const FLUSH_SIZE = 512
const FLUSH_INTERVAL_MS = 5000
const MAX_ATTEMPTS = 4
const RETRY_DELAY_CAP_MS = 30_000
const LOG_INTERVAL_MS = 60_000

/** An OTLP `AnyValue` for one attribute. */
function anyValue(value: string | number | boolean): Record<string, unknown> {
  if (typeof value === 'boolean') return { boolValue: value }
  if (typeof value === 'number') return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
  return { stringValue: value }
}

/** Span attributes as OTLP `KeyValue` pairs. */
function keyValues(attributes: SpanAttributes): { key: string; value: Record<string, unknown> }[] {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: anyValue(value) }))
}

/**
 * The OTLP/HTTP JSON body for a batch of spans, following the `ExportTraceServiceRequest` shape.
 * Ids are lowercase hex, which is what OTLP/JSON expects.
 */
export function encodeTraces(spans: readonly Span[], serviceName: string, resourceAttributes: SpanAttributes): string {
  const kinds: Record<Span['kind'], number> = { internal: 1, server: 2, client: 3, consumer: 5 }
  const body = {
    resourceSpans: [
      {
        resource: { attributes: keyValues({ 'service.name': serviceName, ...resourceAttributes }) },
        scopeSpans: [
          {
            scope: { name: '@factoria-js/telemetry' },
            spans: spans.map((span) => {
              const start = span.startUnixNs
              return {
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
                name: span.name,
                kind: kinds[span.kind],
                startTimeUnixNano: String(start),
                endTimeUnixNano: String(start + BigInt(Math.round(span.durationMs * 1_000_000))),
                attributes: keyValues(span.attributes),
                status: span.error === undefined ? { code: 0 } : { code: 2, message: span.error },
              }
            }),
          },
        ],
      },
    ],
  }
  return JSON.stringify(body)
}

/**
 * A batching OTLP/HTTP exporter: spans queue in memory (oldest dropped beyond 2048), flush every 5 s or
 * at 512 spans, and a failed send is retried on 429/503 (honouring `Retry-After`) before its spans are dropped.
 */
export class OtlpTraceExporter {
  private queue: Span[] = []
  private dropped = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight: Promise<void> = Promise.resolve()
  private lastLog = Number.NEGATIVE_INFINITY
  private readonly url: string
  private readonly headers: Record<string, string>
  private readonly timeoutMs: number
  private readonly serviceName: string
  private readonly resourceAttributes: SpanAttributes
  private readonly send: Send
  private readonly log: (message: string, fields: Record<string, unknown>) => void

  constructor(options: OtlpOptions, serviceName: string, resourceAttributes: SpanAttributes, send: Send, log: (message: string, fields: Record<string, unknown>) => void) {
    this.url = `${options.endpoint.replace(/\/+$/, '')}/v1/traces`
    this.headers = { 'content-type': 'application/json', ...options.headers }
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.serviceName = serviceName
    this.resourceAttributes = resourceAttributes
    this.send = send
    this.log = log
  }

  /** Starts the periodic flush. */
  start(): void {
    this.timer ??= setInterval(() => void this.flush(), FLUSH_INTERVAL_MS)
    this.timer.unref()
  }

  /** Queues one span, dropping the oldest when the queue is full, and flushes early at 512 spans. */
  add(span: Span): void {
    if (this.queue.length >= MAX_QUEUE) {
      this.queue.shift()
      this.dropped += 1
    }
    this.queue.push(span)
    if (this.queue.length >= FLUSH_SIZE) void this.flush()
  }

  /** Sends everything queued now. Resolves once that batch has been sent or dropped. */
  flush(): Promise<void> {
    if (this.queue.length === 0) return this.inFlight
    const batch = this.queue
    this.queue = []
    const sending = this.inFlight.then(() => this.sendWithRetry(batch))
    this.inFlight = sending
    return sending
  }

  /** Stops the timer, then flushes what is left. */
  async shutdown(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    await this.flush()
    await this.inFlight
  }

  private async sendWithRetry(batch: Span[]): Promise<void> {
    const body = encodeTraces(batch, this.serviceName, this.resourceAttributes)
    for (let attempt = 1; ; attempt += 1) {
      try {
        const signal = AbortSignal.timeout(this.timeoutMs)
        const response = await this.send(this.url, { headers: this.headers, body, signal })
        if (response.status >= 200 && response.status < 300) return
        if ((response.status !== 429 && response.status !== 503) || attempt >= MAX_ATTEMPTS) {
          this.fail(`status ${response.status}`, batch.length)
          return
        }
        await sleep(retryDelay(response.headers.get('retry-after'), attempt))
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS) {
          this.fail(error instanceof Error ? error.name : 'network error', batch.length)
          return
        }
        await sleep(retryDelay(null, attempt))
      }
    }
  }

  /** Logs a failed export at most once a minute; `FCT_E166` names the code, and the spans are dropped. */
  private fail(reason: string, count: number): void {
    this.dropped += count
    const now = Date.now()
    if (now - this.lastLog < LOG_INTERVAL_MS) return
    this.lastLog = now
    this.log('FCT_E166 telemetry export failed; spans dropped after retries', { code: 'FCT_E166', reason, dropped: this.dropped })
  }
}

/** The wait before a retry: `Retry-After` in seconds when given, else exponential backoff; capped at 30 s. */
export function retryDelay(retryAfter: string | null, attempt: number): number {
  const seconds = retryAfter === null ? Number.NaN : Number(retryAfter)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, RETRY_DELAY_CAP_MS)
  return Math.min(250 * 2 ** attempt, RETRY_DELAY_CAP_MS)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
