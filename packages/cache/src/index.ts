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
