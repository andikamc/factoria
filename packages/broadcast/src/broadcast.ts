import { FactoriaError, definePlugin } from '@factoria-js/core'
import type { Database, DbValue } from '@factoria-js/database'
import type { SseEvent, WebSocketConnection } from '@factoria-js/http'
import { createPresence } from './presence.ts'
import type { PresenceLease, PresenceMember, PresenceOptions } from './presence.ts'

/** One relayed message. */
export interface BroadcastMessage {
  /** Increasing per driver; usable as an SSE id for resume. */
  readonly id: number
  readonly channel: string
  readonly event: string
  readonly payload: unknown
}

export type BroadcastListener = (message: BroadcastMessage) => void

/** A transport between instances. */
export interface BroadcastDriver {
  publish(channel: string, event: string, payload: unknown): Promise<void>
  /** Starts delivering every message to `deliver`. */
  start(deliver: (message: BroadcastMessage) => void): Promise<void>
  /** Messages after `id` on `channel` (SSE resume). */
  since(channel: string, id: number): Promise<readonly BroadcastMessage[]>
  stop(): Promise<void>
}

/** In-process driver: one instance only (tests, single-node apps). */
export function memoryBroadcast(): BroadcastDriver {
  let deliver: ((message: BroadcastMessage) => void) | undefined
  const log: BroadcastMessage[] = []
  let id = 0
  return {
    async publish(channel, event, payload) {
      const message = { id: ++id, channel, event, payload: structuredClone(payload) }
      log.push(message)
      if (log.length > 1000) log.shift()
      deliver?.(message)
    },
    async start(next) {
      deliver = next
    },
    async since(channel, after) {
      return log.filter((message) => message.channel === channel && message.id > after)
    },
    async stop() {
      deliver = undefined
    },
  }
}

export interface DatabaseBroadcastOptions {
  readonly database: () => Database
  /** Poll interval. Default 250 ms. */
  readonly pollMs?: number
  /** How long rows are kept for resume. Default 10 minutes. */
  readonly retentionMs?: number
}

const TABLE = 'factoria_broadcast'

/**
 * Relays through a table every instance polls: no extra infrastructure. Each instance
 * starts at the current highest id, delivers newer rows in id order, and prunes old ones.
 */
export function databaseBroadcast(options: DatabaseBroadcastOptions): BroadcastDriver {
  const pollMs = options.pollMs ?? 250
  const retentionMs = options.retentionMs ?? 10 * 60 * 1000
  let timer: NodeJS.Timeout | undefined
  let polling: Promise<void> | undefined
  let highWater = 0
  let ready: Promise<void> | undefined

  const ensure = (): Promise<void> => {
    ready ??= (async () => {
      const db = options.database()
      if (await db.schema.hasTable(TABLE)) return
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      const id = db.dialect.name === 'postgres' ? 'bigserial primary key' : db.dialect.name === 'mysql' ? 'bigint auto_increment primary key' : 'integer primary key autoincrement'
      await db.rawQuery(`create table ${q(TABLE)} (${q('id')} ${id}, ${q('channel')} varchar(200) not null, ${q('event')} varchar(200) not null, ${q('payload')} text not null, ${q('created_at')} bigint not null)`)
    })()
    return ready
  }
  const toMessage = (row: Record<string, unknown>): BroadcastMessage => ({ id: Number(row.id), channel: String(row.channel), event: String(row.event), payload: JSON.parse(String(row.payload)) })

  return {
    async publish(channel, event, payload) {
      await ensure()
      await options.database().from(TABLE).insert({ channel, event, payload: JSON.stringify(payload ?? null), created_at: Date.now() })
    },
    async start(deliver) {
      await ensure()
      const db = options.database()
      const top = await db.rawQuery(`select max(${db.dialect.quoteIdentifier('id')}) as ${db.dialect.quoteIdentifier('top')} from ${db.dialect.quoteIdentifier(TABLE)}`)
      highWater = Number(top.rows[0]?.top ?? 0)
      let lastPrune = 0
      const poll = async (): Promise<void> => {
        try {
          const rows = await db.from(TABLE).where('id', '>', highWater).orderBy('id').limit(500).get()
          for (const row of rows) {
            const message = toMessage(row)
            highWater = message.id
            deliver(message)
          }
          if (Date.now() - lastPrune > retentionMs / 10) {
            lastPrune = Date.now()
            await db.from(TABLE).where('created_at', '<', (Date.now() - retentionMs) as DbValue).delete()
          }
        } catch {
          // The next poll retries; a database blip must not stop the relay.
        }
      }
      timer = setInterval(() => {
        polling ??= poll().finally(() => (polling = undefined))
      }, pollMs)
      timer.unref()
    },
    async since(channel, after) {
      await ensure()
      return (await options.database().from(TABLE).where('channel', channel).where('id', '>', after).orderBy('id').limit(1000).get()).map(toMessage)
    },
    async stop() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      await polling
    },
  }
}

/** The `'broadcast'` binding. */
export interface Broadcaster {
  publish(channel: string, event: string, payload: unknown): Promise<void>
  subscribe(channel: string, listener: BroadcastListener): () => void
  /** For `sse()`: replays after `lastEventId`, then streams new messages until `signal` aborts. */
  toSse(channel: string, context: { readonly lastEventId: string | undefined; readonly signal: AbortSignal }): AsyncIterable<SseEvent>
  /** Adds a WebSocket to a channel; it leaves on close. Messages arrive as `{ event, payload }` JSON. */
  join(channel: string, socket: WebSocketConnection): void
  leave(channel: string, socket: WebSocketConnection): void
  /** Presence of `presence:<name>` channels; `joining` and `leaving` events arrive on that channel. */
  readonly presence: {
    /** Marks `member` present on `presence:<name>` until the lease's `leave()` or until it stops refreshing. */
    join(name: string, member: PresenceMember): Promise<PresenceLease>
    /** The members currently present on `presence:<name>`, across every instance. */
    here(name: string): Promise<readonly PresenceMember[]>
  }
}

/** Options of {@link createBroadcaster}. */
export interface BroadcasterOptions {
  /** Enables presence; it stores its rows in the database. Without it, presence calls reject. */
  readonly presence?: PresenceOptions
}

export function createBroadcaster(driver: BroadcastDriver, options: BroadcasterOptions = {}): Broadcaster & { start(): Promise<void>; stop(): Promise<void> } {
  const listeners = new Map<string, Set<BroadcastListener>>()
  const sockets = new Map<string, Set<WebSocketConnection>>()
  const store = options.presence === undefined ? undefined : createPresence(options.presence, (channel, event, payload) => driver.publish(channel, event, payload))
  const withPresence = <T>(run: (presence: NonNullable<typeof store>) => Promise<T>): Promise<T> => {
    if (store === undefined) return Promise.reject(new FactoriaError('FCT_E116', 'Presence needs a database: pass `presence` to broadcast().'))
    return run(store)
  }
  const subscribe = (channel: string, listener: BroadcastListener): (() => void) => {
    let set = listeners.get(channel)
    if (set === undefined) listeners.set(channel, (set = new Set()))
    set.add(listener)
    return () => set.delete(listener)
  }
  const deliver = (message: BroadcastMessage): void => {
    for (const listener of listeners.get(message.channel) ?? []) listener(message)
    for (const socket of sockets.get(message.channel) ?? []) {
      if (socket.closed) {
        sockets.get(message.channel)?.delete(socket)
        continue
      }
      socket.send({ event: message.event, payload: message.payload })
    }
  }
  return {
    async start() {
      await driver.start(deliver)
      store?.start()
    },
    async stop() {
      await store?.stop()
      await driver.stop()
    },
    presence: {
      join: (name, member) => withPresence((presence) => presence.join(name, member)),
      here: (name) => withPresence((presence) => presence.here(name)),
    },
    async publish(channel, event, payload) {
      if (channel === '' || channel.length > 200) throw new FactoriaError('FCT_E116', 'A broadcast channel name must be 1–200 characters.')
      await driver.publish(channel, event, payload)
    },
    subscribe,
    async *toSse(channel, { lastEventId, signal }) {
      const queue: BroadcastMessage[] = []
      let wake: (() => void) | undefined
      const unsubscribe = subscribe(channel, (message) => {
        queue.push(message)
        wake?.()
      })
      try {
        let last = lastEventId === undefined ? 0 : Number(lastEventId) || 0
        if (lastEventId !== undefined) {
          for (const message of await driver.since(channel, last)) {
            last = message.id
            yield { id: message.id, event: message.event, data: message.payload }
          }
        }
        while (!signal.aborted) {
          const message = queue.shift()
          if (message === undefined) {
            await new Promise<void>((resolve) => {
              wake = resolve
              signal.addEventListener('abort', () => resolve(), { once: true })
            })
            wake = undefined
            continue
          }
          if (message.id <= last) continue
          last = message.id
          yield { id: message.id, event: message.event, data: message.payload }
        }
      } finally {
        unsubscribe()
      }
    },
    join(channel, socket) {
      let set = sockets.get(channel)
      if (set === undefined) sockets.set(channel, (set = new Set()))
      set.add(socket)
    },
    leave(channel, socket) {
      sockets.get(channel)?.delete(socket)
    },
  }
}

const broadcastPlugin = definePlugin<BroadcastConfig>({
  name: '@factoria-js/broadcast',
  async boot({ container, config, hooks }) {
    // Bound, so `({ make }) => …` destructuring keeps the container as `this`.
    const presence = config.presence === undefined ? undefined : { ...config.presence, database: () => container.make('db') }
    const broadcaster = createBroadcaster(config.driver({ make: (name: 'db') => container.make(name) }), presence === undefined ? {} : { presence })
    container.instance('broadcast' as never, broadcaster as never)
    await broadcaster.start()
    hooks.on('app:terminating', () => broadcaster.stop())
  },
})

/** Configuration of {@link broadcast}. */
export interface BroadcastConfig {
  /** The transport between instances. */
  readonly driver: (container: { make(name: 'db'): Database }) => BroadcastDriver
  /** Enables presence channels, stored in the database. The `database` option is filled in by the plugin. */
  readonly presence?: Omit<PresenceOptions, 'database'>
}

/**
 * Relays messages between instances:
 * `broadcast({ driver: ({ make }) => databaseBroadcast({ database: () => make('db') }) })`.
 */
export function broadcast(options: BroadcastConfig) {
  return broadcastPlugin(options)
}

declare module '@factoria-js/core' {
  interface ContainerBindings {
    broadcast: Broadcaster
  }
}
