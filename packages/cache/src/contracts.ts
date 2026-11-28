import type { Database } from '@factoria-js/database/contracts'

/**
 * Public types of `@factoria-js/cache`. Locked once written: change them only with an ADR.
 */

/** A cache backend. TTLs are in milliseconds; a missing or `undefined` TTL means "never expires". */
export interface CacheStore {
  /** Returns the stored value, or `undefined` when the key is missing or expired. */
  get<T = unknown>(key: string): Promise<T | undefined>
  /** Stores a value (JSON-compatible or structured-cloneable for the memory store). */
  put(key: string, value: unknown, ttlMs?: number): Promise<void>
  /** Removes a key. Returns true when a live key was removed. */
  forget(key: string): Promise<boolean>
  /**
   * Atomically adds `by` to a numeric key (a missing or expired key starts at 0) and returns the
   * new value. `ttlMs` applies only when the key is created, so a counter keeps a fixed window.
   */
  increment(key: string, by?: number, ttlMs?: number): Promise<number>
  /** Atomic put-if-absent. Returns true when the key was written, false when a live key exists. */
  add(key: string, value: unknown, ttlMs?: number): Promise<boolean>
  /** Removes every key of this store. */
  flush(): Promise<void>
  /**
   * Deletes `key` only when it holds exactly `value`. Used by locks to release only by owner token.
   * Returns true when a key was deleted.
   */
  forgetIfEquals(key: string, value: unknown): Promise<boolean>
  /** Releases resources the store opened. Optional. */
  close?(): Promise<void>
}

/** A named mutual-exclusion lock, held by an owner token. */
export interface Lock {
  /** The lock name. */
  readonly name: string
  /** The random owner token this handle acquires and releases with. */
  readonly owner: string
  /** Tries once. Returns true when this handle now holds the lock. */
  acquire(): Promise<boolean>
  /** Releases the lock only when this handle's token owns it. Returns true when released. */
  release(): Promise<boolean>
  /**
   * Polls until the lock is acquired, up to `waitMs`.
   * @throws FactoriaError FCT_E096 when the wait time elapsed.
   */
  block(waitMs: number): Promise<void>
}

/** Options of {@link CacheManager.funnel}. */
export interface FunnelOptions {
  /** Maximum concurrent runs across every process sharing the store. */
  readonly limit: number
  /** How long one slot is held at most before it expires (crash safety), in ms. */
  readonly ttlMs: number
}

/** A concurrency limiter built from {@link FunnelOptions}. */
export interface Funnel {
  /**
   * Runs `fn` once a slot is free, releasing the slot afterwards (also when `fn` throws).
   * @throws FactoriaError FCT_E096 when no slot became free within `waitMs`.
   */
  run<T>(fn: () => Promise<T> | T, options?: { readonly waitMs?: number }): Promise<T>
}

/** Options of {@link CacheManager.remember}. */
export interface RememberOptions {
  /**
   * Single-flight across processes: on a miss, take the lock `remember:<key>` so only one process
   * computes while the others wait for its value. Default true. `false` keeps only the in-process
   * de-duplication (concurrent calls in one process still share one computation).
   */
  readonly lock?: boolean
  /**
   * How long a caller waits for a computation already running **in this process** (same store and
   * key), in ms. When it runs out the caller computes itself (fail open), so one hung promise cannot
   * hang every caller. Default 10 000.
   */
  readonly waitMs?: number
  /**
   * Overall cap on waiting for **another process** that holds the `remember` lock, in ms. While the
   * lock is held its holder is alive (it renews the lock as it computes), so waiters keep waiting
   * instead of all computing at once; only after this cap, or when the lock store fails, does a
   * waiter compute itself. It also caps how long a holder renews its lock. Default 60 000.
   */
  readonly maxWaitMs?: number
  /**
   * Lifetime of the `remember` lock, in ms. The holder renews it every third of this while it
   * computes, so a long build keeps it; a crashed holder stops renewing and frees it after this long.
   * Default 10 000.
   */
  readonly lockTtlMs?: number
}

/** The `'cache'` container binding. */
export interface CacheManager extends CacheStore {
  /** The names of the configured stores. */
  readonly names: readonly string[]
  /** A configured store by name (the default store when omitted). */
  store(name?: string): CacheStore
  /**
   * Returns the cached value, or computes, stores and returns it. On a miss only one caller computes
   * (single-flight): concurrent calls in this process share one promise per store and key, and other
   * processes on the same store wait on the internal `remember` lock (see {@link RememberOptions}). A
   * compute that throws is not cached. A lock store that fails, or a wait past its cap, never fails
   * the call: the caller computes itself.
   */
  remember<T>(key: string, ttlMs: number | undefined, compute: () => Promise<T> | T, options?: RememberOptions): Promise<T>
  /** A lock handle on the default store. Each call returns a handle with a new owner token. */
  lock(name: string, ttlMs: number): Lock
  /** A concurrency limiter on the default store. */
  funnel(name: string, options: FunnelOptions): Funnel
}

/** Configuration of one store. Build with `memoryStore()`, `databaseStore()` or `failoverStore()`. */
export interface StoreConfig {
  /** Creates the store. Called once per manager, lazily. */
  readonly create: (resolve: (name: string) => CacheStore) => CacheStore
}

/** Configuration of `cache()`. */
export interface CacheConfig<Names extends string = string> {
  /** The store used by `cache.get()`, `cache.lock()` and friends. */
  readonly default: Names
  readonly stores: Readonly<Record<Names, StoreConfig>>
}

/** Options of {@link DatabaseStoreOptions}-based stores. */
export interface DatabaseStoreOptions {
  /** Resolves the database lazily, so the store can be configured before the database plugin boots. */
  readonly database: () => Database
  /** Table name. Defaults to `factoria_cache`. */
  readonly table?: string
}
