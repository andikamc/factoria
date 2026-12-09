import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { FactoriaError } from '@factoria-js/core'
import type { CacheConfig, CacheManager, CacheStore, Funnel, FunnelOptions, FlexibleOptions, Lock, RememberOptions, StoreConfig, TaggedCache } from './contracts.ts'

const POLL_MS = 10
const DEFAULT_FUNNEL_WAIT_MS = 5000
const REMEMBER_POLL_MS = 20
const DEFAULT_REMEMBER_WAIT_MS = 10_000
const DEFAULT_REMEMBER_MAX_WAIT_MS = 60_000
const DEFAULT_REMEMBER_LOCK_TTL_MS = 10_000

/**
 * Prefix of every key the cache writes for its own bookkeeping (locks, funnel slots, remember locks).
 * Keys starting with it are reserved, so an application key such as `lock:x` never blocks a lock.
 */
export const INTERNAL_KEY_PREFIX = 'fct:internal:'
const lockKey = (name: string): string => `${INTERNAL_KEY_PREFIX}lock:${name}`
const funnelKey = (name: string, slot: number): string => `${INTERNAL_KEY_PREFIX}funnel:${name}:${slot}`
const rememberKey = (key: string): string => `${INTERNAL_KEY_PREFIX}remember:${key}`
const tagKey = (tag: string): string => `${INTERNAL_KEY_PREFIX}tag:${tag}`
const flexibleLockKey = (key: string): string => `${INTERNAL_KEY_PREFIX}flexible:${key}`

/** The envelope a {@link CacheManager.flexible} entry is stored in: the value and when it was computed. */
interface FlexibleEntry<T> {
  readonly value: T
  readonly at: number
}

/**
 * The store key of `key` under the current versions of `tags`, so a flush makes the old entries
 * unreachable. Tag versions carry no TTL: a flushed tag keeps its new version for as long as its entries live.
 */
async function taggedKey(store: CacheStore, tags: readonly string[], key: string): Promise<string> {
  const versions = await Promise.all(tags.map(async (tag) => (await store.get<number>(tagKey(tag))) ?? 0))
  return `${INTERNAL_KEY_PREFIX}tagged:${tags.map((tag, index) => `${encodeURIComponent(tag)}=${versions[index]}`).join(',')}:${key}`
}

/** Validates and normalises tag names: sorted, unique and non-empty. Encoding in the key keeps them unambiguous. */
function normaliseTags(names: readonly string[]): string[] {
  const tags = [...new Set(names)].toSorted()
  if (tags.length === 0) throw new FactoriaError('FCT_E097', 'tags() needs at least one tag name.')
  if (tags.some((tag) => tag === '')) throw new FactoriaError('FCT_E097', 'A cache tag name cannot be empty.')
  return tags
}

/** In-flight `remember` computations per store object and key: the in-process half of single-flight. */
const inflight = new WeakMap<CacheStore, Map<string, Promise<unknown>>>()

/** Runs `operation`, turning a store failure into `fallback` (fail open for lock bookkeeping). */
async function orElse<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await operation()
  } catch {
    return fallback
  }
}

/**
 * Keeps a held lock alive while a long computation runs: every `ttlMs / 3` it extends the lock to a
 * full `ttlMs` again, but only while this owner still holds it. Renewing at a third of the TTL leaves
 * two thirds of the TTL as margin, so the lock cannot expire (and be taken over) between the ownership
 * check and the extension unless one store round trip takes that long. Renewal stops after `capMs`,
 * so a hung computation releases the lock to the others eventually. `stop()` waits for a renewal in
 * flight, so a release that follows is never undone by a late renewal.
 */
function keepAlive(store: CacheStore, key: string, owner: string, ttlMs: number, capMs: number): { stop(): Promise<void> } {
  const until = Date.now() + capMs
  let running: Promise<void> = Promise.resolve()
  let stopped = false
  const timer = setInterval(() => {
    if (stopped || Date.now() >= until) return clearInterval(timer)
    running = running.then(async () => {
      if (stopped) return
      if ((await orElse(() => store.get(key), undefined)) === owner && !stopped) await orElse(() => store.put(key, owner, ttlMs), undefined)
    })
  }, Math.max(10, Math.floor(ttlMs / 3)))
  timer.unref()
  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      await running
    },
  }
}

/**
 * Fills `key` after a miss, across processes. The caller that takes the `remember` lock computes
 * (renewing the lock while it does) and the others poll for its value:
 *
 * - while the lock is held — its holder is alive, because a crashed holder stops renewing and the
 *   lock expires after `lockTtlMs` — a waiter keeps waiting, so a long build never triggers a storm;
 * - a free or expired lock is taken over by the next waiter;
 * - a lock store that fails, or a wait longer than `maxWaitMs`, makes the caller compute itself
 *   (fail open) instead of failing.
 */
async function fillOnMiss<T>(store: CacheStore, key: string, ttlMs: number | undefined, compute: () => Promise<T> | T, options: RememberOptions): Promise<T> {
  const produce = async (): Promise<T> => {
    const value = await compute()
    await store.put(key, value, ttlMs)
    return value
  }
  if (options.lock === false) return produce()

  const lockTtlMs = options.lockTtlMs ?? DEFAULT_REMEMBER_LOCK_TTL_MS
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_REMEMBER_MAX_WAIT_MS)
  const lock = lockOn(store, rememberKey(key), `remember:${key}`, lockTtlMs)
  const giveUpAt = Date.now() + maxWaitMs
  for (;;) {
    let acquired: boolean
    try {
      acquired = await lock.acquire()
    } catch {
      return produce()
    }
    if (acquired) {
      const renewal = keepAlive(store, rememberKey(key), lock.owner, lockTtlMs, maxWaitMs)
      try {
        // Another process may have filled the key between our miss and our acquire.
        const hit = await orElse(() => store.get<T>(key), undefined)
        return hit === undefined ? await produce() : hit
      } finally {
        await renewal.stop()
        await orElse(() => lock.release(), false)
      }
    }
    // The lock is held, and a held lock means a live computation (a crashed holder stops renewing and
    // its lock expires; the next loop takes it over). So even after `waitMs` there is no fail-open
    // here: only the overall cap `maxWaitMs`, or a failing store, makes this caller compute itself.
    const left = giveUpAt - Date.now()
    if (left <= 0) return produce()
    await sleep(Math.min(REMEMBER_POLL_MS, left))
    let hit: T | undefined
    try {
      hit = await store.get<T>(key)
    } catch {
      return produce()
    }
    if (hit !== undefined) return hit
  }
}

/**
 * Refreshes a stale `key` in the background, once across processes: the caller that takes the refresh
 * lock computes and stores the value; a failure is logged and the stale value stays in the store.
 */
function refreshInBackground<T>(store: CacheStore, key: string, ttlMs: number, compute: () => Promise<T> | T, options: RememberOptions): void {
  const lockTtlMs = options.lockTtlMs ?? DEFAULT_REMEMBER_LOCK_TTL_MS
  const lock = lockOn(store, flexibleLockKey(key), `flexible:${key}`, lockTtlMs)
  void (async () => {
    if (!(await orElse(() => lock.acquire(), false))) return
    const renewal = keepAlive(store, flexibleLockKey(key), lock.owner, lockTtlMs, options.maxWaitMs ?? DEFAULT_REMEMBER_MAX_WAIT_MS)
    try {
      await store.put(key, { value: await compute(), at: Date.now() } satisfies FlexibleEntry<T>, ttlMs)
    } catch (error) {
      console.error(`The background refresh of the cache key "${key}" failed; the stale value is kept.`, error)
    } finally {
      await renewal.stop()
      await orElse(() => lock.release(), false)
    }
  })()
}

/**
 * Waits for an in-process computation another caller started, at most `waitMs`. When the wait runs
 * out the caller computes itself (fail open): a hung promise must not hang every caller with it.
 */
async function joinWithin<T>(shared: Promise<T>, waitMs: number, fallback: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const expired = Symbol('expired')
  const timeout = new Promise<typeof expired>((resolve) => {
    timer = setTimeout(() => resolve(expired), Math.max(0, waitMs))
  })
  try {
    const outcome = await Promise.race([shared, timeout])
    return outcome === expired ? await fallback() : outcome
  } finally {
    clearTimeout(timer)
  }
}

/** Identity helper that types the store names of a cache configuration. */
export function defineCacheConfig<const Stores extends Readonly<Record<string, StoreConfig>>>(config: {
  readonly default: keyof Stores & string
  readonly stores: Stores
}): CacheConfig<keyof Stores & string> {
  if (!Object.hasOwn(config.stores, config.default)) {
    throw new FactoriaError('FCT_E097', `The default cache store "${config.default}" is not in stores.`)
  }
  return config
}

/**
 * Polls `attempt` every few ms until it returns true or `waitMs` elapsed.
 * @returns true when `attempt` succeeded.
 */
async function poll(attempt: () => Promise<boolean>, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, waitMs)
  for (;;) {
    if (await attempt()) return true
    const left = deadline - Date.now()
    if (left <= 0) return false
    await sleep(Math.min(POLL_MS, left))
  }
}

/** Creates a lock on `store`. Each call has a fresh owner token, so only the acquirer can release. */
export function createLock(store: CacheStore, name: string, ttlMs: number): Lock {
  return lockOn(store, lockKey(name), name, ttlMs)
}

/** A lock stored under `key` (an internal, namespaced key) and reported as `name`. */
function lockOn(store: CacheStore, key: string, name: string, ttlMs: number): Lock {
  const owner = randomUUID()
  return {
    name,
    owner,
    acquire: () => store.add(key, owner, ttlMs),
    release: () => store.forgetIfEquals(key, owner),
    async block(waitMs) {
      if (!(await poll(() => store.add(key, owner, ttlMs), waitMs))) {
        throw new FactoriaError('FCT_E096', `Could not acquire the lock "${name}" within ${waitMs} ms.`, { meta: { lock: name, waitMs }, expose: true })
      }
    },
  }
}

/** Creates a funnel: at most `limit` concurrent runs, each holding one of `limit` slot locks. */
export function createFunnel(store: CacheStore, name: string, options: FunnelOptions): Funnel {
  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new FactoriaError('FCT_E096', `funnel("${name}") needs an integer limit of at least 1.`)
  }
  return {
    async run(fn, runOptions = {}) {
      const waitMs = runOptions.waitMs ?? DEFAULT_FUNNEL_WAIT_MS
      let held: Lock | undefined
      const take = async (): Promise<boolean> => {
        for (let slot = 0; slot < options.limit; slot++) {
          const candidate = lockOn(store, funnelKey(name, slot), `funnel:${name}:${slot}`, options.ttlMs)
          if (await candidate.acquire()) {
            held = candidate
            return true
          }
        }
        return false
      }
      if (!(await poll(take, waitMs))) {
        throw new FactoriaError('FCT_E096', `No funnel slot "${name}" became free within ${waitMs} ms.`, { meta: { funnel: name, limit: options.limit, waitMs }, expose: true })
      }
      try {
        return await fn()
      } finally {
        await held?.release()
      }
    },
  }
}

/**
 * The {@link CacheManager.remember} logic on one store: a hit returns at once, a miss is single-flight in
 * this process and cross-process through the `remember` lock.
 */
async function rememberOn<T>(target: CacheStore, key: string, ttlMs: number | undefined, compute: () => Promise<T> | T, options: RememberOptions): Promise<T> {
  const hit = await target.get<T>(key)
  if (hit !== undefined) return hit
  let pending = inflight.get(target)
  if (pending === undefined) {
    pending = new Map()
    inflight.set(target, pending)
  }
  const shared = pending.get(key)
  // A joiner waits at most its own waitMs for the computation already running in this process. Then
  // it computes itself, without the lock: the lock is held by that same stuck computation here.
  if (shared !== undefined) {
    return joinWithin(shared as Promise<T>, options.waitMs ?? DEFAULT_REMEMBER_WAIT_MS, async () => {
      const value = await compute()
      await target.put(key, value, ttlMs)
      return value
    })
  }
  const flight = fillOnMiss(target, key, ttlMs, compute, options)
  const table = pending
  table.set(key, flight)
  try {
    return await flight
  } finally {
    if (table.get(key) === flight) table.delete(key)
  }
}

/**
 * A tagged view on `target`. Each operation resolves the tags' current versions first, so a flush by any
 * process is seen by the next call.
 */
function taggedView(target: CacheStore, tags: readonly string[]): TaggedCache {
  const keyOf = (key: string) => taggedKey(target, tags, key)
  return {
    tags,
    get: async <T = unknown>(key: string) => target.get<T>(await keyOf(key)),
    put: async (key, value, ttlMs) => target.put(await keyOf(key), value, ttlMs),
    remember: async <T>(key: string, ttlMs: number | undefined, compute: () => Promise<T> | T, options: RememberOptions = {}) =>
      rememberOn(target, await keyOf(key), ttlMs, compute, options),
    async flush() {
      for (const tag of tags) await target.increment(tagKey(tag), 1)
    },
  }
}

/** Builds the `'cache'` binding from a configuration. Stores are created on first use. */
export function createCacheManager(config: CacheConfig): CacheManager {
  const created = new Map<string, CacheStore>()
  const resolving = new Set<string>()

  function store(name: string = config.default): CacheStore {
    const existing = created.get(name)
    if (existing !== undefined) return existing
    if (!Object.hasOwn(config.stores, name)) throw new FactoriaError('FCT_E097', `The cache store "${name}" is not configured.`)
    if (resolving.has(name)) throw new FactoriaError('FCT_E097', `The cache store "${name}" refers to itself through failover.`)
    resolving.add(name)
    try {
      const made = (config.stores[name] as { create: (resolve: (n: string) => CacheStore) => CacheStore }).create((other) => store(other))
      created.set(name, made)
      return made
    } finally {
      resolving.delete(name)
    }
  }

  const fallback = (): CacheStore => store()

  return {
    get names() {
      return Object.keys(config.stores)
    },
    store,
    get: <T = unknown>(key: string) => fallback().get<T>(key),
    put: (key, value, ttlMs) => fallback().put(key, value, ttlMs),
    forget: (key) => fallback().forget(key),
    increment: (key, by, ttlMs) => fallback().increment(key, by, ttlMs),
    add: (key, value, ttlMs) => fallback().add(key, value, ttlMs),
    flush: () => fallback().flush(),
    forgetIfEquals: (key, value) => fallback().forgetIfEquals(key, value),
    remember: async <T>(key: string, ttlMs: number | undefined, compute: () => Promise<T> | T, options: RememberOptions = {}) => rememberOn(fallback(), key, ttlMs, compute, options),
    lock: (name, ttlMs) => createLock(fallback(), name, ttlMs),
    funnel: (name, options) => createFunnel(fallback(), name, options),
    tags: (names) => taggedView(fallback(), normaliseTags(names)),
    flexible: async <T>(key: string, policy: FlexibleOptions, compute: () => Promise<T> | T, options: RememberOptions = {}) => {
      const target = fallback()
      const ttlMs = policy.fresh + policy.stale
      const hit = await target.get<FlexibleEntry<T>>(key)
      if (hit !== undefined) {
        const age = Date.now() - hit.at
        if (age < policy.fresh) return hit.value
        if (age < ttlMs) {
          refreshInBackground(target, key, ttlMs, compute, options)
          return hit.value
        }
      }
      const entry = await rememberOn<FlexibleEntry<T>>(target, key, ttlMs, async () => ({ value: await compute(), at: Date.now() }), options)
      return entry.value
    },
    async close() {
      for (const opened of created.values()) await opened.close?.()
      created.clear()
    },
  }
}
