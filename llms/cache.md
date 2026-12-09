# @factoria-js/cache

- **Version**: `1.2.0`
- **Directory**: `packages/cache`
- **Description**: Factoria cache: memory, database and failover stores, cross-process locks, funnel

## README

# @factoria-js/cache

Cache stores, cross-process locks and a concurrency funnel. No runtime dependencies.

| Store | What it is | Use for |
|---|---|---|
| `memoryStore()` | A `Map` with expiry; values are structured-cloned | Tests, single process |
| `databaseStore({ database, table? })` | A SQL table (`key`, JSON `value`, `expires_at` ms), created on first use | Shared state, **cross-process locks** |
| `failoverStore(['a', 'b'])` | Tries stores in order; all failing is `FCT_E097` (503) | A fallback when a store is down |

TTLs are in milliseconds. A missing TTL means "never expires".

## Set up

```ts
import { cache, databaseStore, defineCacheConfig, failoverStore, memoryStore } from '@factoria-js/cache'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'

const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))

export const config = defineCacheConfig({
  default: 'shared',
  stores: {
    shared: failoverStore(['database', 'memory']),
    database: databaseStore({ database: () => db, table: 'factoria_cache' }),
    memory: memoryStore(),
  },
})

export const plugin = cache(config)
```

The plugin binds `'cache'` (a `CacheManager`). Stores open on first use and close at shutdown.

## Read, write, remember

```ts
import { createCacheManager, defineCacheConfig, memoryStore } from '@factoria-js/cache'

const cache = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))

await cache.put('user:1', { name: 'Ana' }, 60_000)
const user = await cache.get<{ name: string }>('user:1')

// Computes only on a miss, and only once for a burst of callers (single-flight, below).
const report = await cache.remember('report', 5 * 60_000, async () => ({ rows: 42 }))

// Atomic counter; the TTL applies when the counter is created (a fixed window).
const hits = await cache.increment('hits', 1, 60_000)
console.log(user?.name, report.rows, hits)
```

### Single-flight `remember`

A burst of identical requests on a cold key used to run the expensive builder once per request (a
stampede). `remember(key, ttlMs, build, options?)` now lets one caller compute while the rest wait
for its value:

- **In one process**, concurrent calls for the same store and key share one in-flight promise:
  `build` runs once and every caller gets its result. A caller waits for that promise at most its own
  `waitMs` (default 10 s); then it computes itself, so one hung build cannot hang every request.
- **Across processes**, the computing caller holds an internal `remember` lock (see [Locks](#locks))
  on the store and **renews it** every `lockTtlMs / 3` while it builds, so a build longer than
  `lockTtlMs` keeps it. A caller in another process that finds the lock held polls the key every
  20 ms and returns the value as soon as it appears. It keeps waiting as long as the lock is held,
  because a held lock means a live build: a crashed holder stops renewing, its lock expires after
  `lockTtlMs`, and the next waiter takes it over. That way a slow build never turns into a storm.
- **Fail open.** When the lock store throws, or a waiter has waited `maxWaitMs` (default 60 s) in
  total, the caller computes the value itself instead of failing. A slow or broken lock store costs a
  duplicate computation, never an error.
- **A builder that throws** is not cached and releases the lock. The error rejects only the callers
  sharing that promise in the same process; callers in other processes see the lock freed without a
  value, take the lock themselves and run their own builder.

| Option | Default | Meaning |
|---|---|---|
| `lock` | `true` | `false` skips the cross-process lock; in-process sharing stays on |
| `waitMs` | `10_000` | How long a caller waits for a build already running in this process before computing itself |
| `maxWaitMs` | `60_000` | Overall cap on waiting for another process's build (and on how long a holder renews its lock) |
| `lockTtlMs` | `10_000` | Lifetime of the `remember` lock between renewals, so a crashed holder frees it within this time |

Internal keys (locks, funnel slots, remember locks) live under the reserved prefix `fct:internal:`, so
an application key such as `lock:report` never blocks a lock or a `remember`.

```ts
import { createCacheManager, defineCacheConfig, memoryStore } from '@factoria-js/cache'

const cache = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))

let builds = 0
const build = async (): Promise<{ total: number }> => {
  builds++
  return { total: 1_234 }
}

const results = await Promise.all(Array.from({ length: 50 }, () => cache.remember('dashboard', 60_000, build)))
console.log(results.length, builds) // 50 1

// Opt out of the cross-process lock, or wait at most 2 min for another process's build.
await cache.remember('cheap', 60_000, () => 'x', { lock: false })
await cache.remember('heavy', 60_000, build, { maxWaitMs: 120_000, lockTtlMs: 15_000 })
```

Limits: the in-process sharing is per store object, so two managers built from one config in the
same process share work through the lock, not the promise. With `memoryStore()` the lock is
per process, so only the in-process half applies. A second computation can still happen when a
build outlasts `maxWaitMs`, when an in-process caller's `waitMs` runs out, or when one store round
trip takes longer than two thirds of `lockTtlMs` (the renewal margin); size `maxWaitMs` above your
slowest build.

## Tags

`cache.tags(['user:1', 'reports'])` files entries under one or more tags, and `flush()` invalidates every
entry under those tags at once. It works on every store (memory, database and failover) without a new table.

```ts
import { createCacheManager, defineCacheConfig, memoryStore } from '@factoria-js/cache'

const cache = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))

const userTags = cache.tags(['user:1', 'reports'])
await userTags.put('profile', { name: 'Ana' }, 60_000)
const report = await userTags.remember('summary', 60_000, async () => ({ rows: 42 }))

// Only entries filed under 'user:1' (or 'reports') become unreachable; other tags are untouched.
await cache.tags(['user:1']).flush()
console.log(await userTags.get('profile'), report.rows) // undefined 42
```

How it works: each tag has a version counter stored in the cache itself. An entry's store key includes the
current versions of its tags, and `flush()` bumps those versions. Flushed entries are **orphaned**: they are
no longer reachable, but they stay in the store until their TTL ends. A key filed under two tags is dropped by
a flush of either tag. Tag names are case-sensitive and any non-empty string is accepted. Tag versions never
expire, so keep TTLs on tagged entries finite.

## Stale-while-revalidate

`cache.flexible(key, { fresh, stale }, compute)` returns a value immediately, even when it is old:

- within `fresh` ms of computation it returns the stored value;
- between `fresh` and `fresh + stale` ms it returns the stale value at once and starts **one** background
  refresh (across processes, the refresh lock makes only one run);
- past `fresh + stale`, or on a miss, it computes synchronously.

A refresh that throws is logged with `console.error`, and the stale value stays in the store.

```ts
import { createCacheManager, defineCacheConfig, memoryStore } from '@factoria-js/cache'

const cache = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))

const rates = await cache.flexible('exchange-rates', { fresh: 60_000, stale: 300_000 }, async () => ({ usd: 16_250 }))
console.log(rates.usd)
```

The stored entry is an envelope `{ value, at }` and expires after `fresh + stale`. Use a key for `flexible`
only, not for plain `put` or `remember` writes, since a plain value under the same key would not be read as an envelope.

## Locks

`cache.lock(name, ttlMs)` returns a handle with its own random owner token. `release()` only works
for the handle that acquired the lock, so a slow job whose lock expired cannot free a newer owner's lock.

```ts
import { createCacheManager, defineCacheConfig, memoryStore } from '@factoria-js/cache'

const cache = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))

const lock = cache.lock('nightly-report', 30_000)
if (await lock.acquire()) {
  try {
    // only one holder at a time
  } finally {
    await lock.release()
  }
}

// Or wait up to 5 s; throws FCT_E096 (409) when the wait runs out.
const other = cache.lock('nightly-report', 30_000)
await other.block(5_000)
await other.release()
```

With the **database store**, the lock is an `INSERT` into a primary-key column, so it holds
across processes and servers that share the database: the second `INSERT` fails with a unique
violation and `acquire()` returns `false`. A lock whose TTL passed is taken over by the next caller.

## Funnel

A funnel limits how many callers run at once, across every process on the same store.

```ts
import { createCacheManager, defineCacheConfig, memoryStore } from '@factoria-js/cache'

const cache = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
const funnel = cache.funnel('thumbnails', { limit: 3, ttlMs: 60_000 })

// Waits up to 2 s for a free slot, else FCT_E096. The slot is freed even when the function throws.
const result = await funnel.run(async () => 'resized', { waitMs: 2_000 })
console.log(result)
```

`ttlMs` frees a slot whose holder crashed.

## Notes

- `memoryStore()` is per process: use `databaseStore()` for locks and counters that must be shared.
- The database store keeps expired rows until they are read or replaced; delete old rows with a scheduled
  `DELETE … WHERE expires_at < now`.
- Cache values must be JSON-compatible in the database store.

## Config from the container

`cache()` also accepts a function `(container) => CacheConfig`. It is called once, when the `'cache'` binding is first made, so a store can use other bindings such as `'db'`. Plain objects work as before.

## Public entry point

`packages/cache/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/cache`: memory, database and failover stores, owner-token
 * locks that work across processes on a shared database, and a concurrency funnel.
 */
export type * from './contracts.ts'
export { createCacheManager, createFunnel, createLock, defineCacheConfig } from './manager.ts'
export { cache } from './plugin.ts'
export { createDatabaseStore, createFailoverStore, createMemoryStore, databaseStore, failoverStore, memoryStore } from './stores.ts'
export { createRedisStore, redisStore, valkeyStore } from './redis-store.ts'
export type { RedisStoreOptions } from './redis-store.ts'
export { RespError, createRespClient } from './resp.ts'
export type { RespClient, RespClientOptions, RespValue } from './resp.ts'
```
