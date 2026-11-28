import { createRespClient } from '@factoria-js/cache'
import type { RespClient, RespValue } from '@factoria-js/cache'
import type { BroadcastDriver, BroadcastMessage } from './broadcast.ts'

export interface RedisBroadcastOptions {
  /** `redis://`, `rediss://`, `valkey://` or `valkeys://`. Default `redis://127.0.0.1:6379`. */
  readonly url?: string
  /** Prefix of the keys and the pub/sub channel. Default `factoria:broadcast:`. */
  readonly prefix?: string
  /** Messages kept per channel for SSE resume (`since()`). Default 1000. */
  readonly history?: number
}

// One script: a global id, the per-channel history, and the fan-out happen together, so a
// subscriber never sees an id that `since()` cannot find.
const PUBLISH = [
  "local id = redis.call('INCR', KEYS[1])",
  "local msg = cjson.encode({ id = id, channel = ARGV[1], event = ARGV[2], payload = cjson.decode(ARGV[3]) })",
  "redis.call('ZADD', KEYS[2], id, msg)",
  "redis.call('ZREMRANGEBYRANK', KEYS[2], 0, -tonumber(ARGV[4]) - 1)",
  "redis.call('PUBLISH', KEYS[3], msg)",
  'return id',
].join(' ')

function toMessage(raw: RespValue): BroadcastMessage | undefined {
  if (typeof raw !== 'string') return undefined
  const parsed = JSON.parse(raw) as { id: number; channel: string; event: string; payload?: unknown }
  return { id: parsed.id, channel: parsed.channel, event: parsed.event, payload: parsed.payload ?? null }
}

/**
 * Relays messages between instances through Redis or Valkey pub/sub, with no SDK dependency. Ids
 * come from one shared counter, so they increase across every instance and resume with
 * `Last-Event-ID` works on any of them; each channel keeps its last `history` messages.
 *
 * Payloads travel as JSON: `undefined` becomes `null`, and values JSON cannot represent are refused.
 */
export function redisBroadcast(options: RedisBroadcastOptions = {}): BroadcastDriver {
  const url = options.url ?? 'redis://127.0.0.1:6379'
  const prefix = options.prefix ?? 'factoria:broadcast:'
  const history = options.history ?? 1000
  if (!Number.isInteger(history) || history < 1) throw new RangeError(`history must be a positive integer, got ${String(history)}`)
  const counterKey = `${prefix}id`
  const historyKey = (channel: string): string => `${prefix}log:${channel}`
  const pubsubChannel = `${prefix}events`
  const commands = createRespClient({ url })
  let subscriber: RespClient | undefined

  return {
    async publish(channel, event, payload) {
      await commands.command(['EVAL', PUBLISH, 3, counterKey, historyKey(channel), pubsubChannel, channel, event, JSON.stringify(payload ?? null), history])
    },
    async start(deliver) {
      if (subscriber !== undefined) return
      const client = createRespClient({
        url,
        onPush: (push) => {
          const message = toMessage(push[push.length - 1] ?? null)
          if (message !== undefined) deliver(message)
        },
      })
      await client.command(['SUBSCRIBE', pubsubChannel])
      subscriber = client
    },
    async since(channel, id) {
      const rows = (await commands.command(['ZRANGEBYSCORE', historyKey(channel), `(${id}`, '+inf'])) as readonly RespValue[]
      return rows.map(toMessage).filter((message): message is BroadcastMessage => message !== undefined)
    },
    async stop() {
      const client = subscriber
      subscriber = undefined
      await Promise.all([client?.close(), commands.close()])
    },
  }
}
