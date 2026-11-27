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
