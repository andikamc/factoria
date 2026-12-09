import { randomUUID } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { Database } from '@factoria-js/database'

/** A subscriber of a presence channel, as the others see it. */
export interface PresenceMember {
  /** Who the subscriber is, e.g. a user id. One to 191 characters. Two connections with one id show as one member. */
  readonly id: string
  /** JSON-serialisable details the others see, e.g. a display name. */
  readonly info?: unknown
}

/** One joined connection. Call `leave` when the connection closes. */
export interface PresenceLease {
  /** Removes this connection; a second call does nothing. */
  leave(): Promise<void>
}

/** The `presence` option of `createBroadcaster()` and `broadcast()`. */
export interface PresenceOptions {
  /** Resolves the database lazily. Presence rows live in the `factoria_presence` table. */
  readonly database: () => Database
  /** How often each instance refreshes its connections. Default 15 000 ms. */
  readonly heartbeatMs?: number
  /** A connection not refreshed for this long counts as left. Default 45 000 ms. */
  readonly staleMs?: number
}

/** Publishes one presence event through the driver. */
export type PresenceEmit = (channel: string, event: string, payload: unknown) => Promise<void>

/** Presence rows in the database, shared by every instance. */
export interface PresenceStore {
  join(name: string, member: PresenceMember): Promise<PresenceLease>
  here(name: string): Promise<readonly PresenceMember[]>
  start(): void
  stop(): Promise<void>
}

const TABLE = 'factoria_presence'
const MAX_NAME = 191 // `presence:` takes nine of the 200 characters a channel name may hold

const checkName = (value: string, what: string): void => {
  if (value === '' || value.length > MAX_NAME) throw new FactoriaError('FCT_E116', `A presence ${what} must be 1–${MAX_NAME} characters.`)
}

const joined = (member: PresenceMember) => ({ id: member.id, info: member.info ?? null })

/**
 * Presence over one table every instance shares. Each connection holds a row refreshed by the
 * instance it lives on; a row not refreshed in time is removed by whichever instance notices, and that
 * removal publishes `leaving`. A member is present while it has at least one fresh row.
 */
export function createPresence(options: PresenceOptions, emit: PresenceEmit): PresenceStore {
  const heartbeatMs = options.heartbeatMs ?? 15_000
  const staleMs = options.staleMs ?? 45_000
  // Connections this instance holds: token → channel and member. Only these are refreshed here.
  const local = new Map<string, { readonly channel: string; readonly member: PresenceMember }>()
  let ready: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined
  let beating: Promise<void> | undefined

  const ensure = (): Promise<void> => {
    ready ??= (async () => {
      const db = options.database()
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      await db.rawQuery(
        `create table if not exists ${q(TABLE)} (${q('token')} varchar(36) primary key, ${q('channel')} varchar(200) not null, ${q('member_id')} varchar(191) not null, ${q('info')} text not null, ${q('seen_at')} bigint not null)`,
      )
    })().catch((error: unknown) => {
      ready = undefined
      throw error
    })
    return ready
  }

  const table = () => options.database().from(TABLE)

  const countFresh = async (channel: string, memberId: string): Promise<number> =>
    (await table().where('channel', channel).where('member_id', memberId).where('seen_at', '>=', Date.now() - staleMs).get()).length

  const insertRow = async (channel: string, token: string, member: PresenceMember): Promise<void> => {
    await table().insert({ token, channel, member_id: member.id, info: JSON.stringify(member.info ?? null), seen_at: Date.now() })
  }

  /** Removes rows not refreshed in time (optionally only of one channel or member) and announces `leaving` where a member has none left. */
  async function expire(channel?: string, memberId?: string): Promise<void> {
    const limit = Date.now() - staleMs
    let query = table().where('seen_at', '<', limit)
    if (channel !== undefined) query = query.where('channel', channel)
    if (memberId !== undefined) query = query.where('member_id', memberId)
    for (const row of await query.get()) {
      const name = String(row.channel)
      const id = String(row.member_id)
      // Conditional on staleness: a row refreshed since the read above survives.
      const deleted = await table().where('token', String(row.token)).where('seen_at', '<', limit).delete()
      if (deleted !== 1) continue
      if ((await countFresh(name, id)) === 0) await emit(name, 'leaving', { id, info: JSON.parse(String(row.info)) })
    }
  }

  async function leave(token: string): Promise<void> {
    const entry = local.get(token)
    if (entry === undefined) return
    local.delete(token)
    const deleted = await table().where('token', token).delete()
    // Zero when the row already expired elsewhere, which announced the leave itself.
    if (deleted === 1 && (await countFresh(entry.channel, entry.member.id)) === 0) await emit(entry.channel, 'leaving', joined(entry.member))
  }

  async function beat(): Promise<void> {
    await ensure()
    const seenAt = Date.now()
    for (const [token, entry] of local) {
      if (!local.has(token)) continue
      const refreshed = await table().where('token', token).update({ seen_at: seenAt })
      if (refreshed > 0) continue
      // The row expired while the connection was alive (a stalled heartbeat): join again.
      const wasPresent = (await countFresh(entry.channel, entry.member.id)) > 0
      await insertRow(entry.channel, token, entry.member)
      if (!wasPresent) await emit(entry.channel, 'joining', joined(entry.member))
    }
    await expire()
  }

  return {
    async join(name, member) {
      checkName(name, 'channel name')
      checkName(member.id, 'member id')
      await ensure()
      const channel = `presence:${name}`
      await expire(channel, member.id)
      const wasPresent = (await countFresh(channel, member.id)) > 0
      const token = randomUUID()
      await insertRow(channel, token, member)
      local.set(token, { channel, member })
      if (!wasPresent) await emit(channel, 'joining', joined(member))
      return { leave: () => leave(token) }
    },
    async here(name) {
      checkName(name, 'channel name')
      await ensure()
      const members = new Map<string, PresenceMember>()
      const rows = await table().where('channel', `presence:${name}`).where('seen_at', '>=', Date.now() - staleMs).get()
      for (const row of rows) {
        const id = String(row.member_id)
        if (!members.has(id)) members.set(id, { id, info: JSON.parse(String(row.info)) })
      }
      return [...members.values()]
    },
    start() {
      timer = setInterval(() => {
        beating ??= beat()
          .catch(() => undefined) // The next tick retries; a database blip must not stop the heartbeat.
          .finally(() => (beating = undefined))
      }, heartbeatMs)
      timer.unref()
    },
    async stop() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      // Connections held here are not released: other instances expire them after `staleMs`.
      await beating
    },
  }
}
