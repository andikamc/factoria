# @factoria-js/telemetry

- **Version**: `1.1.0`
- **Directory**: `packages/telemetry`
- **Description**: Factoria telemetry: OpenTelemetry traces over OTLP/HTTP and Prometheus metrics from the framework's tracing channels

## README

# @factoria-js/telemetry

OpenTelemetry traces over OTLP/HTTP and Prometheus metrics, built from the framework's tracing channels. No third-party dependencies: spans, the batch exporter and the Prometheus text format are implemented here.

It subscribes to `factoria:http.request`, `factoria:db.query` and `factoria:job.process`, turns each operation into a span, records metrics from the same events, and installs the W3C `traceparent` propagator used by outgoing HTTP and queued jobs.

## Setup

<!-- file: factoria.config.ts -->
```ts
import { defineConfig } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { telemetry } from '@factoria-js/telemetry'

export default defineConfig({
  plugins: [
    http(),
    telemetry({
      serviceName: 'billing-api',
      otlp: { endpoint: 'http://collector:4318' },
      metrics: { path: '/metrics', token: process.env.METRICS_TOKEN },
    }),
  ],
})
```

## Options

- `serviceName` (required): the OpenTelemetry `service.name`.
- `otlp.endpoint`: collector base URL; spans go to `${endpoint}/v1/traces`. Omit it to record metrics only. `otlp.headers` adds request headers and `otlp.timeoutMs` sets the per-request timeout (default 10 000).
- `sampleRatio`: share of root traces recorded, from 0 to 1 (default 1). Child spans follow their parent's decision.
- `resourceAttributes`: extra resource attributes sent with every batch.
- `enabled`: `false` subscribes to nothing and installs no propagator.
- `metrics.path` (default `/metrics`), `metrics.token`, `metrics.public`: see below.

## Spans

- HTTP requests: a server span named `{method} {route pattern}`, with `http.request.method`, `http.route`, `url.path`, `url.scheme` and `http.response.status_code`. Only the route pattern is used, never the raw path with its ids. Query strings, headers and bodies are never recorded.
- Database queries: a client span named after the SQL keyword (`SELECT`, `INSERT`, …), with `db.system` and `db.operation.name`. The statement text and bindings are never recorded.
- Jobs: a consumer span with the queue and job name and an `outcome` of `ok` or `failed`. The `factoria:job.process` channel is subscribed, but no package in this repository publishes it yet, so no job spans or job metrics are produced until one does.

A 5xx response, or a thrown error, marks the span as an error. The error type is recorded as its `FCT_E…` code or class name, never its message.

An incoming `traceparent` header is honoured as the parent. A malformed, all-zero or version `ff` header is ignored and a new trace starts.

## Export

Spans queue in memory (at most 2048; the oldest is dropped and counted). The queue is sent every 5 seconds or at 512 spans, and again on shutdown. A 429 or 503 response is retried up to four times, honouring `Retry-After`. When a batch still fails, its spans are dropped and `FCT_E166` is logged, at most once a minute.

## Metrics

- `http_server_request_duration_seconds` (histogram; `method`, `route`, `status_code`)
- `http_server_active_requests` (gauge)
- `db_client_operation_duration_seconds` (histogram; `system`, `operation`)
- `job_duration_seconds` (histogram; `queue`, `job`, `outcome`)
- `process_cpu_seconds_total`, `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, and the event-loop delay gauges, refreshed on each scrape.

The metrics route is protected: a scrape must send `Authorization: Bearer <token>`, compared in constant time. Without a `token` the route is not mounted unless `public: true` is set, so an unprotected endpoint is always an explicit choice.

## Propagation

The plugin installs a `TracePropagator` with `@factoria-js/core`'s `setTracePropagator`. Outgoing HTTP requests and queued jobs then carry `traceparent` (and `tracestate`) from the active span, and the receiving side runs its work as a child of that trace.

## Shutdown

On `app:terminating` the plugin unsubscribes, removes the propagator, stops the event-loop sampler and flushes the remaining spans.

## Public entry point

`packages/telemetry/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/telemetry`: OpenTelemetry spans exported over OTLP/HTTP, W3C trace
 * propagation, and Prometheus metrics, all built from the framework's tracing channels.
 */
export { telemetry } from './plugin.ts'
export type { TelemetryOptions } from './plugin.ts'
export { parseTraceparent, formatTraceparent } from './traceparent.ts'
export type { SpanContext } from './traceparent.ts'
```
