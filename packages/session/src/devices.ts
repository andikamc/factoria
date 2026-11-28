/**
 * Per-device session limits (1.2.0): at most N signed-in sessions of each device kind per user.
 *
 * Storage: one record per user in the session store itself, under `devices:<sha256(user id)>` (never a valid session
 * cookie id, so it cannot be presented as one). It holds one slot per signed-in session: a SHA-256 of the session id
 * (never the id), the kind, when it signed in and when it was last seen.
 *
 * Atomicity: a sign-in claims its slot with `SessionStore.update(id, merge)`; the admission decision is made INSIDE
 * `merge`, so the memory store (one synchronous step) and the database store (compare-and-set, re-merged when it loses
 * a race) never admit more sessions than the limit when devices sign in at the same moment.
 */
import { createHash } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext, Logger } from '@factoria-js/core'
import type { DeviceClaim, DeviceLimitOptions, SessionRecord, SessionStore } from './contracts.ts'

/** Session data key of this session's slot reference: the user record id and the hash of the session id. */
export const DEVICE_KEY = 'factoria.device'
const STATE_KEY = 'factoria.session.devices'
const MOBILE = /Mobi|Android|iPhone|iPad|iPod|Windows Phone|IEMobile|Opera Mini|BlackBerry/i

interface Slot {
  /** SHA-256 (base64url) of the session id. */
  readonly h: string
  /** Device kind. */
  readonly k: string
  /** Signed in at (epoch ms). */
  readonly c: number
  /** Last seen at (epoch ms). */
  readonly a: number
}

/** Stored in the session: which user record holds this session's slot, and the hash it was claimed with. */
interface DeviceRef {
  readonly u: string
  readonly h: string
}

export function hashSessionId(id: string): string {
  return createHash('sha256').update(id).digest('base64url')
}

function recordIdFor(userId: string | number): string {
  return `devices:${createHash('sha256').update(`factoria.devices\u0000${String(userId)}`).digest('hex').slice(0, 40)}`
}

function slotsOf(record: SessionRecord | undefined): Slot[] {
  const raw = record?.data.s
  if (!Array.isArray(raw)) return []
  return raw.filter((slot): slot is Slot => typeof slot === 'object' && slot !== null && typeof (slot as Slot).h === 'string' && typeof (slot as Slot).k === 'string')
}

function isRef(value: unknown): value is DeviceRef {
  return typeof value === 'object' && value !== null && typeof (value as DeviceRef).u === 'string' && typeof (value as DeviceRef).h === 'string'
}

/** Default classifier: `mobile` for phone and tablet User-Agents, `web` for everything else. */
export function classifyDevice(request: Request): string {
  return MOBILE.test(request.headers.get('user-agent') ?? '') ? 'mobile' : 'web'
}

/** What the request-scoped helpers need; created once per middleware. */
export interface DeviceLimiter {
  readonly mode: 'enforce' | 'monitor' | 'off'
  claim(ctx: HttpContext, session: { readonly id: string; get(key: string): unknown; put(key: string, value: unknown): void }, userId: string | number): Promise<DeviceClaim>
  /** Before the handler: false when this session lost its slot (evicted, idle) and must be signed out (enforce). */
  check(session: { readonly id: string; get(key: string): unknown }): Promise<boolean>
  /** After the handler: follows a changed session id, frees the slot of a signed-out session. */
  settle(refAtStart: unknown, session: { readonly id: string; get(key: string): unknown; put(key: string, value: unknown): void }): Promise<void>
}

export function createDeviceLimiter(store: SessionStore, options: DeviceLimitOptions, defaultIdleMs: number, now: () => number, logger?: Logger): DeviceLimiter {
  const mode = options.mode ?? 'enforce'
  const idleMs = options.idleMs ?? defaultIdleMs
  const classify = options.classify ?? classifyDevice
  for (const [kind, limit] of Object.entries(options.limits)) {
    if (!Number.isInteger(limit) || limit < 1) throw new FactoriaError('FCT_E090', `deviceLimit.limits.${kind} must be a positive whole number.`)
  }
  for (const name of ['default', 'total'] as const) {
    const value = options[name]
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) throw new FactoriaError('FCT_E090', `deviceLimit.${name} must be a positive whole number.`)
  }
  /** The limit of one kind: its own entry, else `default`; undefined is unlimited. */
  const limitOf = (kind: string): number | undefined => (Object.hasOwn(options.limits, kind) ? options.limits[kind] : options.default)
  if (!Number.isInteger(idleMs) || idleMs < 1) throw new FactoriaError('FCT_E090', 'deviceLimit.idleMs must be a positive whole number.')

  /** Atomic read-merge-write of one user's slots; `change` is pure and may run more than once. */
  const updateSlots = async (recordId: string, change: (slots: Slot[], at: number) => Slot[] | undefined): Promise<void> => {
    const apply = (current: SessionRecord | undefined): SessionRecord | undefined => {
      const at = now()
      const live = slotsOf(current).filter((slot) => slot.a + idleMs > at)
      const next = change(live, at)
      if (next === undefined) return undefined
      const last = next.reduce((max, slot) => Math.max(max, slot.a), at)
      return { data: { s: next }, expiresAt: last + idleMs }
    }
    if (store.update !== undefined) await store.update(recordId, apply)
    else {
      // A custom store without update(): same merge, but two sign-ins at the same moment may both get in.
      const next = apply(await store.read(recordId))
      if (next !== undefined) await store.write(recordId, next)
    }
  }

  return {
    mode,
    async claim(ctx, session, userId) {
      const kind = classify(ctx.request)
      const limit = limitOf(kind)
      const total = options.total
      const recordId = recordIdFor(userId)
      const hash = hashSessionId(session.id)
      const previous = session.get(DEVICE_KEY)
      // Signing in again on the same device (same user) keeps its slot instead of taking another.
      const reuse = isRef(previous) && previous.u === recordId ? previous.h : undefined
      let outcome: DeviceClaim = { kind, active: 0, evicted: 0, overLimit: false }
      if (mode === 'off') return outcome
      // Another user signed in on this browser before: that user's slot is freed, not left to idle out.
      if (isRef(previous) && previous.u !== recordId) await updateSlots(previous.u, (slots) => slots.filter((slot) => slot.h !== previous.h))
      /** Which limit refused the claim, for the message. */
      let exceeded: { readonly scope: 'kind' | 'total'; readonly limit: number } | undefined
      await updateSlots(recordId, (slots, at) => {
        exceeded = undefined
        const others = slots.filter((slot) => slot.h !== hash && slot.h !== reuse)
        const own = slots.find((slot) => slot.h === hash || slot.h === reuse)
        const byAge = (a: Slot, b: Slot): number => a.c - b.c
        const sameKind = others.filter((slot) => slot.k === kind).toSorted(byAge)
        const mine: Slot = { h: hash, k: kind, c: own?.c ?? at, a: at }
        const kindOver = limit !== undefined && sameKind.length >= limit
        const totalOver = total !== undefined && others.length >= total
        if (own !== undefined || (!kindOver && !totalOver)) {
          outcome = { kind, active: sameKind.length + 1, evicted: 0, overLimit: false }
          return [...others, mine]
        }
        exceeded = kindOver ? { scope: 'kind', limit: limit! } : { scope: 'total', limit: total! }
        if (mode === 'monitor') {
          outcome = { kind, active: sameKind.length + 1, evicted: 0, overLimit: true }
          return [...others, mine]
        }
        if (options.evict === 'oldest') {
          // Free the oldest sessions of this kind for the kind limit, then the oldest of any kind for the total.
          const evict = new Set<string>()
          if (kindOver) for (const slot of sameKind.slice(0, sameKind.length - limit! + 1)) evict.add(slot.h)
          if (total !== undefined) {
            const remaining = others.filter((slot) => !evict.has(slot.h)).toSorted(byAge)
            for (const slot of remaining.slice(0, Math.max(0, remaining.length - total + 1))) evict.add(slot.h)
          }
          const kept = others.filter((slot) => !evict.has(slot.h))
          outcome = { kind, active: kept.filter((slot) => slot.k === kind).length + 1, evicted: evict.size, overLimit: false }
          return [...kept, mine]
        }
        outcome = { kind, active: sameKind.length, evicted: 0, overLimit: true }
        return undefined
      })
      if (outcome.overLimit && mode === 'enforce') {
        const reached = exceeded?.scope === 'total' ? `${exceeded.limit} device(s) in total` : `${exceeded?.limit ?? limit} ${kind} device(s)`
        throw new FactoriaError('FCT_E131', `This account is already signed in on ${reached}. Sign out on one of them first.`, {
          expose: true,
          meta: { kind, limit: exceeded?.limit, scope: exceeded?.scope },
        })
      }
      if (outcome.overLimit) logger?.warn({ kind, limit: exceeded?.limit, scope: exceeded?.scope, active: outcome.active }, 'Device session limit exceeded (monitor mode: allowed)')
      session.put(DEVICE_KEY, { u: recordId, h: hash } satisfies DeviceRef)
      return outcome
    },
    async check(session) {
      const ref = session.get(DEVICE_KEY)
      if (mode === 'off' || !isRef(ref)) return true
      const record = await store.read(ref.u)
      const at = now()
      const slot = slotsOf(record).find((entry) => entry.h === ref.h && entry.a + idleMs > at)
      if (slot === undefined) return mode !== 'enforce'
      // Refresh "last seen" once a quarter of the idle timeout has passed, not on every request.
      if (at - slot.a >= idleMs / 4) {
        await updateSlots(ref.u, (slots) => slots.map((entry) => (entry.h === ref.h ? { ...entry, a: at } : entry)))
      }
      return true
    },
    async settle(refAtStart, session) {
      if (mode === 'off') return
      const ref = session.get(DEVICE_KEY)
      if (isRef(ref)) {
        const hash = hashSessionId(session.id)
        if (ref.h === hash) return
        // The id changed (regenerate(), e.g. impersonation): the slot follows it instead of taking another.
        await updateSlots(ref.u, (slots) => slots.map((entry) => (entry.h === ref.h ? { ...entry, h: hash } : entry)))
        session.put(DEVICE_KEY, { u: ref.u, h: hash } satisfies DeviceRef)
        return
      }
      // Signed out (invalidate()) during this request: free its slot at once.
      if (isRef(refAtStart)) await updateSlots(refAtStart.u, (slots) => slots.filter((entry) => entry.h !== refAtStart.h))
    },
  }
}

/** The request's limiter, set by the session middleware when `deviceLimit` is configured. */
export function deviceLimiterOf(ctx: HttpContext): DeviceLimiter | undefined {
  return ctx.state[STATE_KEY] as DeviceLimiter | undefined
}

export function setDeviceLimiter(ctx: HttpContext, limiter: DeviceLimiter): void {
  ctx.state[STATE_KEY] = limiter
}
