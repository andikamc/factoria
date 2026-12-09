/**
 * Public API of `@factoria-js/telemetry`: OpenTelemetry spans exported over OTLP/HTTP, W3C trace
 * propagation, and Prometheus metrics, all built from the framework's tracing channels.
 */
export { telemetry } from './plugin.ts'
export type { TelemetryOptions } from './plugin.ts'
export { parseTraceparent, formatTraceparent } from './traceparent.ts'
export type { SpanContext } from './traceparent.ts'
