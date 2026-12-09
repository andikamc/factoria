/**
 * A child process for the cross-process single-flight test: opens the shared SQLite cache, waits for
 * the start signal file, calls `remember` once with a slow build, and prints the value it got.
 * Each build bumps a counter key in the same cache, so the parent can count builds across processes.
 *
 * argv: <sqlite file> <start file> <build ms> <waitMs> <lockTtlMs>
 */
import { existsSync } from '@factoria-js/support/fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { createCacheManager, databaseStore, defineCacheConfig } from '../src/index.ts'

const [file, start, buildMs, waitMs, lockTtlMs] = process.argv.slice(2)
if (file === undefined || start === undefined) throw new Error('usage: remember-child <sqlite file> <start file> <build ms> <waitMs> <lockTtlMs>')

const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file, busyTimeout: 30_000 }) } }))
const cache = createCacheManager(defineCacheConfig({ default: 'db', stores: { db: databaseStore({ database: () => db }) } }))
try {
  // Touch the table so it exists before the race starts.
  await cache.get('warm-up')
  console.log('ready')
  while (!existsSync(start)) await sleep(5)
  const value = await cache.remember(
    'storm-report',
    60_000,
    async () => {
      await cache.increment('storm-builds')
      await sleep(Number(buildMs))
      return { built: process.pid }
    },
    { waitMs: Number(waitMs), lockTtlMs: Number(lockTtlMs) },
  )
  console.log(`value ${JSON.stringify(value)}`)
} finally {
  await db.close()
}
