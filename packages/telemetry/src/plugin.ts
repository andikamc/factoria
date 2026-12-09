import { timingSafeEqual } from 'node:crypto'
import { FactoriaError, definePlugin, setTracePropagator, tracingChannels } from '@factoria-js/core'
import type { Router } from '@factoria-js/http'
import { createPropagator } from './context.ts'
import { OtlpTraceExporter, type OtlpOptions, type Send } from './exporter.ts'
import { instrument, type ChannelRule, type Span, type SpanAttributes } from './instrument.ts'
import { Registry, addProcessMetrics, createMetrics, type Metrics } from './metrics.ts'
import { parseTraceparent } from './traceparent.ts'

/** Options of the `telemetry()` plugin. */
export interface TelemetryOptions {
  /** `service.name` of the resource, e.g. `billing-api`. */
  readonly serviceName: string
  /** OTLP/HTTP trace export. Omit it to record metrics only. */
  readonly otlp?: OtlpOptions | undefined
  /** Share of root traces recorded, from 0 to 1. Default 1. Child spans follow their parent. */
  readonly sampleRatio?: number | undefined
  /** Extra `resource` attributes sent with every batch. */
  readonly resourceAttributes?: SpanAttributes | undefined
  /** `false` subscribes to nothing and installs no propagator. Default true. */
  readonly enabled?: boolean | undefined
  /** Prometheus scrape endpoint. Omit it to serve no metrics route. */
  readonly metrics?: MetricsOptions | undefined
}

/** Prometheus metrics endpoint settings. */
export interface MetricsOptions {
  /** Route the scrape endpoint is mounted on. Default `/metrics`. */
  readonly path?: string | undefined
  /** Bearer token a scrape must present. */
  readonly token?: string | undefined
  /** Serve metrics without a token. Only for endpoints kept off the public network. Without a token, the route is refused unless this is true. */
  readonly public?: boolean | undefined
}

/** Compares a presented token with the expected one in constant time. */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  if (a.length !== b.length) {
    // Compare anyway so a wrong length does not return faster than a wrong value.
    timingSafeEqual(b, b)
    return false
  }
  return timingSafeEqual(a, b)
}

/** The token of an `Authorization: Bearer <token>` header, or undefined when the header is not a bearer credential. */
function bearerToken(header: string | null): string | undefined {
  const match = header === null ? null : /^Bearer (.+)$/i.exec(header)
  return match?.[1]
}

/** The first keyword of a SQL statement, upper-cased. Only this word is recorded, never the statement. */
function sqlOperation(sql: string): string {
  return sql.trimStart().split(/\s/, 1)[0]?.toUpperCase() || 'QUERY'
}

/** Span and metric rules for the three channels the framework publishes. Exported for the tests. */
export function channelRules(metrics: Metrics): { readonly http: ChannelRule; readonly db: ChannelRule; readonly job: ChannelRule } {
  const http: ChannelRule = {
    kind: 'server',
    name: (context) => (context as { readonly span: { readonly name: string } }).span.name,
    attributes: (context) => {
      const { span } = context as { readonly span: { readonly attributes: SpanAttributes } }
      return {
        'http.request.method': String(span.attributes['http.request.method']),
        'url.path': String(span.attributes['url.path']),
        'url.scheme': String(span.attributes['url.scheme']),
      }
    },
    remoteParent: (context) => {
      const { request } = context as { readonly request: Request }
      return parseTraceparent(request.headers.get('traceparent'), request.headers.get('tracestate'))
    },
    onStart: () => metrics.httpActive.inc({}),
    finish: (span, context) => {
      // The kernel fills in the route and status while the request runs; copy them once it has finished.
      const { span: info } = context as { readonly span: { readonly name: string; readonly attributes: SpanAttributes } }
      span.name = info.name
      span.attributes['http.route'] = typeof info.attributes['http.route'] === 'string' ? info.attributes['http.route'] : 'unmatched'
      span.attributes['http.response.status_code'] = Number(info.attributes['http.response.status_code'] ?? 0)
      if (typeof info.attributes['error.type'] === 'string') span.error = info.attributes['error.type']
    },
    onEnd: (span) => {
      metrics.httpActive.dec({})
      metrics.httpDuration.observe(
        {
          method: String(span.attributes['http.request.method']),
          route: String(span.attributes['http.route']),
          status_code: String(span.attributes['http.response.status_code']),
        },
        span.durationMs / 1000,
      )
    },
  }
  const db: ChannelRule = {
    kind: 'client',
    name: (context) => sqlOperation((context as { readonly sql: string }).sql),
    attributes: (context) => {
      const { dialect, sql } = context as { readonly dialect?: string | undefined; readonly sql: string }
      return { 'db.system': dialect ?? 'unknown', 'db.operation.name': sqlOperation(sql) }
    },
    onEnd: (span) => {
      metrics.dbDuration.observe({ system: String(span.attributes['db.system']), operation: String(span.attributes['db.operation.name']) }, span.durationMs / 1000)
    },
  }
  const job: ChannelRule = {
    kind: 'consumer',
    name: (context) => `process ${String((context as { readonly job?: unknown }).job ?? 'job')}`,
    attributes: (context) => {
      const { queue, job: name } = context as { readonly queue?: unknown; readonly job?: unknown }
      return { 'messaging.system': 'factoria', 'messaging.operation.type': 'process', queue: String(queue ?? 'default'), job: String(name ?? 'unknown') }
    },
    finish: (span) => {
      span.attributes.outcome = span.error === undefined ? 'ok' : 'failed'
    },
    onEnd: (span) => {
      metrics.jobDuration.observe({ queue: String(span.attributes.queue), job: String(span.attributes.job), outcome: String(span.attributes.outcome) }, span.durationMs / 1000)
    },
  }
  return { http, db, job }
}

/** The default OTLP transport: the global `fetch`. The body is read so the connection is reused. */
const fetchSend: Send = async (url, init) => {
  const response = await fetch(url, { method: 'POST', headers: init.headers, body: init.body, signal: init.signal })
  await response.arrayBuffer()
  return { status: response.status, headers: response.headers }
}

const httpPlugin = definePlugin<TelemetryOptions>({
  name: '@factoria-js/telemetry',
  register({ config }) {
    if (config.enabled === false) return
    if (config.metrics !== undefined && config.metrics.token === undefined && config.metrics.public !== true) {
      throw new FactoriaError('FCT_E024', 'The telemetry metrics route needs a token, or public: true to serve it unprotected.')
    }
  },
  boot({ config, hooks, extend, logger }) {
    if (config.enabled === false) return
    const sampleRatio = config.sampleRatio ?? 1
    if (!(sampleRatio >= 0 && sampleRatio <= 1)) throw new FactoriaError('FCT_E024', 'The telemetry sampleRatio must be between 0 and 1.')

    const registry = new Registry()
    const metrics = createMetrics(registry)
    const stopLoop = config.metrics === undefined ? undefined : addProcessMetrics(registry)
    const rules = channelRules(metrics)

    const exporter = config.otlp === undefined
      ? undefined
      : new OtlpTraceExporter(config.otlp, config.serviceName, config.resourceAttributes ?? {}, fetchSend, (message, fields) => logger.error(message, fields))
    exporter?.start()

    const onSpan = (span: Span): void => {
      if (span.sampled) exporter?.add(span)
    }
    const unbind = [
      instrument(tracingChannels.httpRequest, rules.http, sampleRatio, onSpan),
      instrument(tracingChannels.dbQuery, rules.db, sampleRatio, onSpan),
      instrument(tracingChannels.jobProcess, rules.job, sampleRatio, onSpan),
    ]
    setTracePropagator(createPropagator())

    if (config.metrics !== undefined) {
      const path = config.metrics.path ?? '/metrics'
      const token = config.metrics.token
      const isPublic = config.metrics.public === true
      extend.router((router: Router) => {
        router.get(path, ({ request }) => {
          if (!isPublic && !tokenMatches(bearerToken(request.headers.get('authorization')), token ?? '')) {
            return new Response('Unauthorized', { status: 401, headers: { 'www-authenticate': 'Bearer' } })
          }
          return new Response(registry.render(), { headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' } })
        })
      })
    }

    hooks.on('app:terminating', async () => {
      for (const stop of unbind) stop()
      setTracePropagator(undefined)
      stopLoop?.()
      await exporter?.shutdown()
    })
  },
})

/**
 * The `@factoria-js/telemetry` plugin. It subscribes to the HTTP, database and job tracing channels,
 * builds OpenTelemetry spans and Prometheus metrics from them, installs the W3C trace propagator, and
 * (optionally) exports spans over OTLP/HTTP and serves a protected metrics route.
 */
export function telemetry(options: TelemetryOptions) {
  return httpPlugin(options)
}
