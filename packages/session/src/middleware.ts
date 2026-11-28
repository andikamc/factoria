import { randomBytes } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext, Logger } from '@factoria-js/core'
import type { Database } from '@factoria-js/database'
import type { Middleware } from '@factoria-js/http'
import type { DatabaseResolver, DeviceClaim, FlashInputOptions, SameSite, Session, SessionCookieOptions, SessionOptions, SessionRecord, SessionStore } from './contracts.ts'
import { DEVICE_KEY, createDeviceLimiter, setDeviceLimiter } from './devices.ts'
import { flashInput as writeFlashInput, old as readOldInput } from './input.ts'
import { databaseSessionStore, memorySessionStore } from './stores.ts'

/** 32 random bytes in base64url are exactly 43 characters. Anything else in a cookie is not ours. */
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/
const COOKIE_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/
const STATE_KEY = 'factoria.session'
const TWO_HOURS = 2 * 60 * 60 * 1000

interface ResolvedCookie {
  readonly name: string
  readonly secure: boolean
  readonly httpOnly: boolean
  readonly sameSite: SameSite
  readonly path: string
  readonly maxAgeMs: number
}

/** A session id: 32 random bytes, base64url. */
export function newSessionId(): string {
  return randomBytes(32).toString('base64url')
}

function resolveCookie(options: SessionCookieOptions = {}): ResolvedCookie {
  const cookie: ResolvedCookie = {
    name: options.name ?? 'fct_session',
    secure: options.secure ?? true,
    httpOnly: options.httpOnly ?? true,
    sameSite: options.sameSite ?? 'Lax',
    path: options.path ?? '/',
    maxAgeMs: options.maxAgeMs ?? TWO_HOURS,
  }
  if (!COOKIE_NAME.test(cookie.name)) throw new FactoriaError('FCT_E090', `Session cookie name "${cookie.name}" is not a valid cookie name.`)
  if (/[;\s,]/.test(cookie.path)) throw new FactoriaError('FCT_E090', 'Session cookie path must not contain ";", "," or spaces.')
  if (!Number.isInteger(cookie.maxAgeMs) || cookie.maxAgeMs < 1000) throw new FactoriaError('FCT_E090', 'Session cookie maxAgeMs must be a whole number of at least 1000.')
  if (cookie.sameSite === 'None' && !cookie.secure) throw new FactoriaError('FCT_E090', 'A SameSite=None session cookie must also be Secure.')
  return cookie
}

function serializeCookie(cookie: ResolvedCookie, value: string, maxAgeMs: number, now: number): string {
  const parts = [`${cookie.name}=${value}`, `Path=${cookie.path}`, `Max-Age=${Math.floor(maxAgeMs / 1000)}`, `Expires=${new Date(now + maxAgeMs).toUTCString()}`]
  if (cookie.httpOnly) parts.push('HttpOnly')
  if (cookie.secure) parts.push('Secure')
  parts.push(`SameSite=${cookie.sameSite}`)
  return parts.join('; ')
}

function readCookie(header: string | null, name: string): string | undefined {
  if (header === null) return undefined
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator !== -1 && part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim()
  }
  return undefined
}

function toMap(value: unknown): Map<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? new Map(Object.entries(value)) : new Map()
}

/** Stored shape: `d` data, `f` flash, `n` which request set each flash key (left out when there is no flash). */
function flashRecord(d: Map<string, unknown>, f: Map<string, unknown>, n: Map<string, unknown>): SessionRecord['data'] {
  return n.size === 0 ? { d: Object.fromEntries(d), f: Object.fromEntries(f) } : { d: Object.fromEntries(d), f: Object.fromEntries(f), n: Object.fromEntries(n) }
}

/** `ctx.session`, or FCT_E090 when the route does not run the `session` middleware. */
export function sessionOf(ctx: HttpContext): Session {
  const session = ctx.state[STATE_KEY] as Session | undefined
  if (session === undefined) {
    throw new FactoriaError('FCT_E090', 'ctx.session was used on a route without the session middleware. Add use: ["session"] to the route or its group.')
  }
  return session
}

const FORBIDDEN_SHARE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

interface ViewSharer {
  share(key: string, value: unknown): void
}

function viewOf(ctx: HttpContext): ViewSharer | undefined {
  if (!('view' in ctx)) return undefined
  const candidate = (ctx as { readonly view?: unknown }).view
  return typeof candidate === 'object' && candidate !== null && typeof (candidate as ViewSharer).share === 'function'
    ? (candidate as ViewSharer)
    : undefined
}

function validateShareKeys(keys: readonly string[] | undefined): readonly string[] {
  if (keys === undefined || keys.length === 0) return []
  for (const key of keys) {
    if (typeof key !== 'string' || key === '' || FORBIDDEN_SHARE_KEYS.has(key)) {
      throw new FactoriaError('FCT_E090', `Session shareFlash key "${String(key)}" is invalid.`)
    }
  }
  return [...new Set(keys)]
}

/**
 * Route middleware that shares the listed flash keys from `ctx.session` to `ctx.view` (when `@factoria-js/view` is
 * installed) for the current render. Use this when you prefer per-route sharing over `session({ shareFlash })`.
 */
export function shareFlash(keys: readonly string[]): Middleware {
  const validated = validateShareKeys(keys)
  return (ctx, next) => {
    if (validated.length > 0) {
      const view = viewOf(ctx)
      const session = ctx.state[STATE_KEY] as Session | undefined
      if (view !== undefined && session !== undefined) {
        for (const key of validated) {
          const value = session.get(key)
          if (value !== undefined) view.share(key, value)
        }
      }
    }
    return next()
  }
}

interface OpenSession {
  readonly session: Session
  /** True when `key` was flashed by the previous request. */
  hasFlash(key: string): boolean
  /** Saves when needed and attaches the cookie to the response. */
  commit(response: Response): Promise<Response>
}

async function openSession(store: SessionStore, cookie: ResolvedCookie, ttlMs: number, now: () => number, request: Request, claimDevice: (session: Session, userId: string | number) => Promise<DeviceClaim | undefined>): Promise<OpenSession> {
  const presented = readCookie(request.headers.get('cookie'), cookie.name)
  let id = ''
  let persisted = false
  let expiresAt = 0
  let data = new Map<string, unknown>()
  let flashOld = new Map<string, unknown>()
  const flashNew = new Map<string, unknown>()
  let dirty = false
  let invalidated = false
  // What this request changed, so a save can be merged onto what other requests saved meanwhile.
  const putKeys = new Set<string>()
  const removedKeys = new Set<string>()
  /**
   * Flash as it was read: the token of the request that set each key (`data.n`) and, for records written
   * before tokens existed, the value as JSON. Spent on save unless another request flashed that key again.
   */
  const flashRead = new Map<string, { readonly token: unknown; readonly json: string }>()
  /** Marks this request's flashes, so a later save can tell them from the ones it read (even when the value is equal). */
  let flashToken: string | undefined

  if (presented !== undefined && ID_PATTERN.test(presented)) {
    const record = await store.read(presented)
    if (record !== undefined && record.expiresAt > now()) {
      id = presented
      persisted = true
      expiresAt = record.expiresAt
      data = toMap(record.data.d)
      flashOld = toMap(record.data.f)
      const tokens = toMap(record.data.n)
      for (const [key, value] of flashOld) flashRead.set(key, { token: tokens.get(key), json: JSON.stringify(value) })
      // Flash data is delivered once: rewrite the record without it.
      dirty = flashOld.size > 0
    } else if (record !== undefined) {
      await store.destroy(presented)
    }
  }
  const isNewAtStart = !persisted
  if (!persisted) id = newSessionId()

  function get(key: string, fallback?: unknown): unknown {
    if (data.has(key)) return data.get(key)
    if (flashOld.has(key)) return flashOld.get(key)
    return fallback
  }

  /** Forgets `key` only when it is stored, so pulling a missing key writes nothing. */
  function pull(key: string): unknown {
    const value = get(key)
    if (data.has(key) || flashOld.has(key)) session.forget(key)
    return value
  }

  const session: Session = {
    get id() {
      return id
    },
    get isNew() {
      return isNewAtStart
    },
    get: get as Session['get'],
    pull: pull as Session['pull'],
    put(key, value) {
      data.set(key, value)
      putKeys.add(key)
      removedKeys.delete(key)
      dirty = true
    },
    forget(key) {
      data.delete(key)
      flashOld.delete(key)
      flashNew.delete(key)
      putKeys.delete(key)
      removedKeys.add(key)
      dirty = true
    },
    flash(key, value) {
      flashNew.set(key, value)
      flashToken ??= randomBytes(9).toString('base64url')
      dirty = true
    },
    flashInput(input: Readonly<Record<string, unknown>>, inputOptions?: FlashInputOptions) {
      writeFlashInput(session, input, inputOptions)
    },
    old: (<T = unknown>(key: string, fallback?: T): T | undefined => readOldInput(session, key, fallback)) as Session['old'],
    all() {
      return Object.fromEntries([...flashOld, ...data])
    },
    async regenerate() {
      if (persisted) await store.destroy(id)
      id = newSessionId()
      persisted = false
      invalidated = false
      dirty = true
    },
    async invalidate() {
      if (persisted) await store.destroy(id)
      id = newSessionId()
      persisted = false
      data = new Map()
      flashOld = new Map()
      flashNew.clear()
      dirty = false
      invalidated = true
    },
    claimDevice: (userId) => claimDevice(session, userId),
  }

  /**
   * This request's changes on top of the record as stored now, which other requests may have saved since
   * this one read it. `undefined` (save nothing) when the record is gone: another request ran
   * `invalidate()` or `regenerate()`, and writing would bring the old id back.
   */
  function mergeOnto(current: SessionRecord | undefined, at: number): SessionRecord | undefined {
    if (current === undefined) return undefined
    const d = toMap(current.data.d)
    for (const key of removedKeys) d.delete(key)
    for (const key of putKeys) d.set(key, data.get(key))
    const f = toMap(current.data.f)
    const n = toMap(current.data.n)
    // The flash this request read is spent, unless another request has flashed that key again since:
    // its token differs then, even for an equal value. A record without tokens falls back to the value.
    for (const [key, read] of flashRead) {
      if (!f.has(key)) continue
      const same = read.token !== undefined || n.has(key) ? n.get(key) === read.token : JSON.stringify(f.get(key)) === read.json
      if (same) f.delete(key)
    }
    for (const key of removedKeys) f.delete(key)
    for (const [key, value] of flashNew) {
      f.set(key, value)
      n.set(key, flashToken)
    }
    for (const key of n.keys()) if (!f.has(key)) n.delete(key)
    return { data: flashRecord(d, f, n), expiresAt: at + ttlMs }
  }

  /**
   * Saves the existing session by merge. False when there was nothing left to merge onto.
   * With `refreshOnly` (this request changed nothing, it only slides the idle timeout) it also saves nothing
   * once the row has moved since this request read it: another request has already refreshed or saved it,
   * so a lost compare-and-set is not a conflict to retry, let alone an error.
   */
  async function saveMerged(at: number, refreshOnly = false): Promise<boolean> {
    let landed = false
    const merge = (current: SessionRecord | undefined): SessionRecord | undefined => {
      const next = refreshOnly && current !== undefined && current.expiresAt !== expiresAt ? undefined : mergeOnto(current, at)
      landed = next !== undefined
      return next
    }
    if (store.update !== undefined) {
      await store.update(id, merge)
    } else {
      // A store without update(): not atomic, so two overlapping saves can still lose a change.
      const next = merge(await store.read(id))
      if (next !== undefined) await store.write(id, next)
    }
    if (landed) expiresAt = at + ttlMs
    return landed
  }

  async function commit(response: Response): Promise<Response> {
    const at = now()
    let setCookie: string | undefined
    if (dirty && persisted) {
      if (await saveMerged(at)) setCookie = serializeCookie(cookie, id, cookie.maxAgeMs, at)
    } else if (dirty) {
      // New, regenerated or invalidated-then-written: nothing stored under this id to merge with.
      expiresAt = at + ttlMs
      // Flash set during this request is available to the next one; flash from the last one is spent.
      const tokens = new Map([...flashNew.keys()].map((key): [string, unknown] => [key, flashToken]))
      await store.write(id, { data: flashRecord(data, flashNew, tokens), expiresAt })
      setCookie = serializeCookie(cookie, id, cookie.maxAgeMs, at)
    } else if (invalidated) {
      setCookie = serializeCookie(cookie, '', 0, at)
    } else if (persisted && expiresAt - at < ttlMs / 2) {
      // Idle timeout slides: refresh the record once half of it is gone, not on every request. Only a refresh,
      // so when a parallel request got there first this one skips quietly (it never fails a request).
      if (await saveMerged(at, true)) setCookie = serializeCookie(cookie, id, cookie.maxAgeMs, at)
    }
    if (setCookie === undefined) return response
    // Rebuild instead of mutating: responses from fetch() or Response.redirect() have immutable headers.
    const headers = new Headers(response.headers)
    headers.append('set-cookie', setCookie)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  return { session, hasFlash: (key: string) => flashOld.has(key), commit }
}

/**
 * The `session` middleware. Loads the session named by the cookie (or starts a new one), exposes it as
 * `ctx.session`, and after the handler saves it only when it changed. A request that never writes to the
 * session sets no cookie and writes no row.
 *
 * Two requests of one browser that run at the same time are merged key by key: each save re-reads the
 * stored session and applies only the keys that request put or forgot (and its flash), so changes to
 * different keys are all kept. Two requests writing the same key still conflict: the later save wins.
 * After `invalidate()` or `regenerate()` the old id is gone, and an overlapping request does not bring it
 * back (it saves nothing). The built-in stores do the re-read and the write atomically (`SessionStore.update`);
 * a custom store without `update` gets the same merge but not the atomicity. If a handler throws, nothing is saved.
 *
 * @param database Connection, or a function returning it, for `store: 'database'` (the default).
 */
export function createSessionMiddleware(options: SessionOptions = {}, database?: Database | DatabaseResolver, logger?: Logger): Middleware {
  const cookie = resolveCookie(options.cookie)
  const ttlMs = options.idleTimeoutMs ?? cookie.maxAgeMs
  if (!Number.isInteger(ttlMs) || ttlMs < 1) throw new FactoriaError('FCT_E090', 'Session idleTimeoutMs must be a positive whole number.')
  const shareKeys = validateShareKeys(options.shareFlash)
  const now = options.now ?? Date.now
  const choice = options.store ?? 'database'
  let store: SessionStore
  if (typeof choice === 'object') {
    store = choice
  } else if (choice === 'memory') {
    store = memorySessionStore()
  } else {
    if (database === undefined) throw new FactoriaError('FCT_E090', 'store: "database" needs a database connection. Install the database() plugin or pass a store.')
    store = databaseSessionStore(database)
  }

  const limiter = options.deviceLimit === undefined ? undefined : createDeviceLimiter(store, options.deviceLimit, ttlMs, now, logger)

  return async (ctx, next) => {
    // Already opened by an outer group: reuse it so the cookie is written once.
    if (ctx.state[STATE_KEY] !== undefined) return next()
    const claim = async (session: Session, userId: string | number): Promise<DeviceClaim | undefined> => {
      if (limiter === undefined) return undefined
      // An impersonating admin acts in their own session: no slot is taken for the target.
      if (ctx.state[IMPERSONATING_STATE] === true) return undefined
      return limiter.claim(ctx, session, userId)
    }
    const opened = await openSession(store, cookie, ttlMs, now, ctx.request, claim)
    ctx.state[STATE_KEY] = opened.session
    if (shareKeys.length > 0) {
      const view = viewOf(ctx)
      if (view !== undefined) {
        for (const key of shareKeys) {
          if (opened.hasFlash(key)) view.share(key, opened.session.get(key))
        }
      }
    }
    if (limiter === undefined) return opened.commit(await next())
    setDeviceLimiter(ctx, limiter)
    // A session whose slot was taken by a newer sign-in (evict: 'oldest') or expired idle is signed out.
    if (!(await limiter.check(opened.session))) await opened.session.invalidate()
    const refAtStart = opened.session.get(DEVICE_KEY)
    const response = await next()
    await limiter.settle(refAtStart, opened.session)
    return opened.commit(response)
  }
}

/** Set by `@factoria-js/auth` while a request is impersonated (kept as a string so this package needs no auth import). */
const IMPERSONATING_STATE = 'factoria.auth.impersonating'
