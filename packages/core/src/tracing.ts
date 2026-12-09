import { tracingChannel } from 'node:diagnostics_channel'
import type { TracingChannel } from 'node:diagnostics_channel'
import { TRACING_CHANNELS } from './contracts.ts'
import type { TracingChannelName } from './contracts.ts'

/**
 * The `TracingChannel`s published by Factoria. APM tools can subscribe through
 * `node:diagnostics_channel` alone, without importing Factoria.
 */
export const tracingChannels: { readonly [K in keyof typeof TRACING_CHANNELS]: TracingChannel } = {
  httpRequest: tracingChannel(TRACING_CHANNELS.httpRequest),
  dbQuery: tracingChannel(TRACING_CHANNELS.dbQuery),
  viewRender: tracingChannel(TRACING_CHANNELS.viewRender),
  jobProcess: tracingChannel(TRACING_CHANNELS.jobProcess),
  commandRun: tracingChannel(TRACING_CHANNELS.commandRun),
}

const channelsByName = new Map<string, TracingChannel>(
  (Object.keys(TRACING_CHANNELS) as (keyof typeof TRACING_CHANNELS)[]).map((key) => [TRACING_CHANNELS[key], tracingChannels[key]]),
)

/**
 * Runs `fn` inside a tracing span: subscribers receive `start`, `end`, `asyncStart`, `asyncEnd`
 * and `error` (on rejection). With no subscriber, `fn` runs untouched.
 */
export function traceAsync<T>(channelName: TracingChannelName, context: object, fn: () => Promise<T>): Promise<T> {
  const channel = channelsByName.get(channelName)
  if (channel === undefined || !channel.hasSubscribers) return fn()
  return channel.tracePromise(fn, context)
}

/** Carries trace context across process boundaries (queue jobs, outgoing HTTP). Installed by a telemetry plugin. */
export interface TracePropagator {
  /** The current trace context as headers to send along (e.g. { traceparent }), or undefined outside a trace. */
  inject(): Record<string, string> | undefined
  /** Runs fn with the trace context read from carrier as the parent. */
  run<T>(carrier: Readonly<Record<string, string>>, fn: () => T): T
}

let propagator: TracePropagator | undefined

/** Installs the trace propagator, or removes it with `undefined`. */
export function setTracePropagator(next: TracePropagator | undefined): void {
  propagator = next
}

/** Headers that carry the current trace, or undefined when no propagator is installed or no trace is active. */
export function traceCarrier(): Record<string, string> | undefined {
  return propagator?.inject()
}

/** Runs fn as a child of the trace in carrier; with no propagator (or an empty carrier) it just runs fn. */
export function withTraceCarrier<T>(carrier: Readonly<Record<string, string>> | undefined, fn: () => T): T {
  if (propagator === undefined || carrier === undefined || Object.keys(carrier).length === 0) return fn()
  return propagator.run(carrier, fn)
}
