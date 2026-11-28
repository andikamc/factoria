/**
 * Public contracts of `@factoria-js/session`.
 *
 * A session lives on the server. The browser only holds an opaque id in a cookie; the data sits in a
 * {@link SessionStore} (the database by default, memory for tests).
 */
import type { Database } from '@factoria-js/database'

declare module '@factoria-js/core' {
  interface HttpContext {
    /** The request's session. Needs the `session` middleware; without it, reading this throws FCT_E090. */
    readonly session: Session
  }
}

/** What a store keeps for one session id. */
export interface SessionRecord {
  /** JSON-serializable values. */
  readonly data: Readonly<Record<string, unknown>>
  /** Epoch milliseconds after which the record is dead. */
  readonly expiresAt: number
}

/**
 * Where session data lives. Stores never see the clock: the middleware compares `expiresAt` itself,
 * so a store only has to remember what it was given.
 */
export interface SessionStore {
  read(id: string): Promise<SessionRecord | undefined>
  write(id: string, record: SessionRecord): Promise<void>
  destroy(id: string): Promise<void>
  /**
   * Optional. Reads the record of `id`, passes it to `merge` (`undefined` when there is none) and stores
   * what `merge` returns (nothing when it returns `undefined`) as one step: two updates of one id must not
   * interleave between the read and the write. `merge` is synchronous and may be called more than once
   * (a store that lost a race reads again and merges again); only the last result is stored. Without this
   * method the middleware merges through `read` and `write`, and two overlapping saves can still lose a change.
   */
  update?(id: string, merge: (current: SessionRecord | undefined) => SessionRecord | undefined): Promise<void>
}

export type SameSite = 'Lax' | 'Strict' | 'None'

export interface SessionCookieOptions {
  /** Default `fct_session`. */
  readonly name?: string
  /** Default `true`. Turn off only for plain-HTTP local development. */
  readonly secure?: boolean
  /** Default `true`: scripts cannot read the cookie. */
  readonly httpOnly?: boolean
  /** Default `'Lax'`. */
  readonly sameSite?: SameSite
  /** Default `/`. */
  readonly path?: string
  /** Cookie lifetime, renewed whenever the session is saved. Default 2 hours. */
  readonly maxAgeMs?: number
}

export interface SessionOptions {
  /** `'database'` (default) uses the `'db'` binding; `'memory'` is for tests and single-process tools. */
  readonly store?: 'database' | 'memory' | SessionStore
  readonly cookie?: SessionCookieOptions
  /** How long an idle session stays valid. Default: the cookie's `maxAgeMs`. */
  readonly idleTimeoutMs?: number
  /** Clock in epoch milliseconds. Tests pass a fake so expiry never needs a sleep. */
  readonly now?: () => number
  /**
   * Opt-in: at most N signed-in sessions per user and device kind, e.g. `{ limits: { web: 2, mobile: 1 } }`.
   * `@factoria-js/auth`'s session guard claims a slot on `login()`; impersonation never takes one.
   */
  readonly deviceLimit?: DeviceLimitOptions
  /**
   * Flash keys to share automatically with `ctx.view.share(key, value)` (when `@factoria-js/view` is installed)
   * on the next request that reads those flashed values.
   */
  readonly shareFlash?: readonly string[]
}

/** Options for {@link Session.flashInput} and `flashInput()`. */
export interface FlashInputOptions {
  /** Extra field names (or dotted paths) to exclude from flashed input, on top of sensitive keys. */
  readonly except?: readonly string[]
}

export interface DeviceLimitOptions {
  /** Sessions allowed per device kind. A kind without an entry gets `default` (no limit without one). */
  readonly limits: Readonly<Record<string, number>>
  /** The limit of every kind that has no entry in `limits`. Set it so an unexpected kind is not unlimited. */
  readonly default?: number
  /** Sessions allowed per user across every kind together. */
  readonly total?: number
  /**
   * The kind of the signing-in device. Default: `mobile` for phone/tablet User-Agents, else `web`. The User-Agent
   * is chosen by the client, so it decides only WHICH limit applies: use `total` (and `default`) to cap the sum.
   */
  readonly classify?: (request: Request) => string
  /** A slot unused for this long frees itself. Default: the session idle timeout. */
  readonly idleMs?: number
  /** `enforce` (default) refuses or evicts; `monitor` only logs a warning; `off` keeps no slots at all. */
  readonly mode?: 'enforce' | 'monitor' | 'off'
  /** Over the limit in `enforce` mode: sign out the oldest session of that kind instead of refusing (FCT_E131). */
  readonly evict?: 'oldest'
}

/** Outcome of a sign-in's slot claim. */
export interface DeviceClaim {
  readonly kind: string
  /** Sessions of this kind after the claim (this one included). */
  readonly active: number
  /** Older sessions signed out to make room (`evict: 'oldest'`). */
  readonly evicted: number
  /** True when the limit was exceeded: refused in `enforce` mode, allowed and logged in `monitor` mode. */
  readonly overLimit: boolean
}

/** The session of one request. */
export interface Session {
  /** The current id. Changes after `regenerate()` and `invalidate()`. */
  readonly id: string
  /** True when the request carried no valid session cookie. */
  readonly isNew: boolean
  get<T = unknown>(key: string): T | undefined
  get<T = unknown>(key: string, fallback: T): T
  /**
   * Reads `key` like `get()`, then forgets it. A flash value read this way is gone for the next request too.
   * Optional so a `Session` written without it still type-checks; the session middleware always provides it.
   */
  pull?<T = unknown>(key: string): T | undefined
  put(key: string, value: unknown): void
  /** Removes `key`. */
  forget(key: string): void
  /** Readable with `get()` during the NEXT request only (e.g. a message after a redirect). */
  flash(key: string, value: unknown): void
  /**
   * Flashes form `input` for the next request (`old()`), omitting sensitive fields (passwords, tokens, secrets, etc.).
   * Optional so `Session` mocks without it still type-check; the session middleware always provides it.
   */
  flashInput?(input: Readonly<Record<string, unknown>>, options?: FlashInputOptions): void
  /**
   * Reads a value from the form input flashed on the previous request (`'email'` or `'address.city'`), returning
   * `fallback` when absent. Optional; the session middleware always provides it.
   */
  old?<T = unknown>(key: string, fallback?: T): T | undefined
  /** A copy of every value, including the flash data left by the previous request. */
  all(): Record<string, unknown>
  /** New id, same data; the old id stops working. Call it on every login to stop session fixation. */
  regenerate(): Promise<void>
  /** Logout: deletes the stored data now and clears the cookie (or starts a fresh session if you write again). */
  invalidate(): Promise<void>
  /**
   * Claims a device slot for `userId` (call it on sign-in, after `regenerate()`). Over the limit in `enforce` mode it
   * throws FCT_E131 (409), or signs out the oldest session of that kind with `evict: 'oldest'`. Without `deviceLimit`
   * configured it does nothing. Optional so a `Session` written without it still type-checks; the
   * session middleware always provides it (`DeviceSession`).
   */
  claimDevice?(userId: string | number): Promise<DeviceClaim | undefined>
}

/** The session the built-in middleware creates: it always has `claimDevice`. */
export interface DeviceSession extends Session {
  claimDevice(userId: string | number): Promise<DeviceClaim | undefined>
}

/** Options of {@link databaseSessionStore}. */
export interface DatabaseSessionStoreOptions {
  /** Default `factoria_sessions`. A plain identifier. */
  readonly table?: string
}

export type DatabaseResolver = () => Database
