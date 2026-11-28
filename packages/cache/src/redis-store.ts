import { FactoriaError } from '@factoria-js/core'
import type { CacheStore, StoreConfig } from './contracts.ts'
import { createRespClient } from './resp.ts'
import type { RespClient } from './resp.ts'

export interface RedisStoreOptions {
  /** `redis://`, `rediss://`, `valkey://` or `valkeys://`. Default `redis://127.0.0.1:6379`. */
  readonly url?: string
  /** A client to use instead of opening one (a shared connection, tests). The store does not close it. */
  readonly client?: RespClient
  /** Prepended to every key. With a prefix, `flush()` deletes only the prefixed keys; without one it runs `FLUSHDB`. */
  readonly prefix?: string
}

// Both run as one script so a concurrent writer cannot slip between the read and the write.
const INCREMENT = "local v = redis.call('INCRBY', KEYS[1], ARGV[1]) if v == tonumber(ARGV[1]) and tonumber(ARGV[2]) > 0 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return v"
const COMPARE_AND_DELETE = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end"

function ttlArgs(ttlMs: number | undefined): (string | number)[] {
  if (ttlMs === undefined) return []
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new FactoriaError('FCT_E097', `The cache ttl must be a non-negative number of milliseconds, got ${String(ttlMs)}.`)
  return ['PX', Math.max(1, Math.ceil(ttlMs))]
}

function decode<T>(raw: unknown): T | undefined {
  return typeof raw === 'string' ? (JSON.parse(raw) as T) : undefined
}

/**
 * A Redis or Valkey store over the built-in RESP2 client: shared counters, locks and cooldowns
 * between processes, with no SDK dependency. Values are stored as JSON.
 */
export function createRedisStore(options: RedisStoreOptions = {}): CacheStore {
  const owned = options.client === undefined
  const client = options.client ?? createRespClient({ url: options.url ?? 'redis://127.0.0.1:6379' })
  const prefix = options.prefix ?? ''
  const k = (key: string): string => prefix + key
  return {
    async get<T = unknown>(key: string) {
      return decode<T>(await client.command(['GET', k(key)]))
    },
    async put(key, value, ttlMs) {
      await client.command(['SET', k(key), JSON.stringify(value ?? null), ...ttlArgs(ttlMs)])
    },
    async forget(key) {
      return (await client.command(['DEL', k(key)])) === 1
    },
    async increment(key, by = 1, ttlMs) {
      if (!Number.isInteger(by)) throw new FactoriaError('FCT_E097', `Redis increments by whole numbers only, got ${String(by)}.`)
      const ttl = ttlMs === undefined ? 0 : (ttlArgs(ttlMs)[1] as number)
      return Number(await client.command(['EVAL', INCREMENT, 1, k(key), by, ttl]))
    },
    async add(key, value, ttlMs) {
      return (await client.command(['SET', k(key), JSON.stringify(value ?? null), 'NX', ...ttlArgs(ttlMs)])) === 'OK'
    },
    async flush() {
      if (prefix === '') {
        await client.command(['FLUSHDB'])
        return
      }
      const pattern = `${prefix.replace(/[*?[\]\\]/g, '\\$&')}*`
      let cursor = '0'
      do {
        const [next, keys] = (await client.command(['SCAN', cursor, 'MATCH', pattern, 'COUNT', 500])) as readonly [string, readonly string[]]
        cursor = next
        if (keys.length > 0) await client.command(['DEL', ...keys])
      } while (cursor !== '0')
    },
    async forgetIfEquals(key, value) {
      return (await client.command(['EVAL', COMPARE_AND_DELETE, 1, k(key), JSON.stringify(value ?? null)])) === 1
    },
    async close() {
      if (owned) await client.close()
    },
  }
}

/** Config for a Redis store; see {@link createRedisStore}. */
export function redisStore(options: RedisStoreOptions = {}): StoreConfig {
  return { create: () => createRedisStore(options) }
}

/** Config for a Valkey store: Valkey speaks the same protocol, so this differs only in its default URL. */
export function valkeyStore(options: RedisStoreOptions = {}): StoreConfig {
  return { create: () => createRedisStore({ url: 'valkey://127.0.0.1:6379', ...options }) }
}
