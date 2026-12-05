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
