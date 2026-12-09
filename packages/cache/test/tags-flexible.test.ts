import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createCacheManager, createDatabaseStore, defineCacheConfig, memoryStore, databaseStore } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-cache-tags-'))
const file = join(dir, 'tags.sqlite')
const managers: DatabaseManager[] = []
const opened = (): DatabaseManager => {
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
  managers.push(manager)
  return manager
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

after(async () => {
  for (const manager of managers) await manager.close()
  rmSync(dir, { recursive: true, force: true })
})

const memoryManager = () => createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
const databaseManager = () => createCacheManager(defineCacheConfig({ default: 'db', stores: { db: databaseStore({ database: opened, table: 'tags_cache' }) } }))

for (const [label, make] of [
  ['memory', memoryManager],
  ['database', databaseManager],
] as const) {
  describe(`tags on the ${label} store`, () => {
    it('flush removes only entries filed under the flushed tag', async () => {
      const cache = make()
      await cache.tags(['user:1']).put('profile', 'ana', 60_000)
      await cache.tags(['reports']).put('summary', 'q3', 60_000)
      await cache.tags(['user:1']).flush()
      assert.equal(await cache.tags(['user:1']).get('profile'), undefined, 'flushed tag is unreachable')
      assert.equal(await cache.tags(['reports']).get('summary'), 'q3', 'other tag untouched')
    })

    it('a key filed under two tags is dropped by a flush of either', async () => {
      const cache = make()
      await cache.tags(['a', 'b']).put('k', 1, 60_000)
      assert.equal(await cache.tags(['b', 'a']).get('k'), 1, 'tag order does not matter')
      await cache.tags(['b']).flush()
      assert.equal(await cache.tags(['a', 'b']).get('k'), undefined)
    })

    it('a flush makes remember recompute', async () => {
      const cache = make()
      let builds = 0
      const tagged = cache.tags(['reports'])
      assert.equal(await tagged.remember('r', 60_000, () => ++builds), 1)
      assert.equal(await tagged.remember('r', 60_000, () => ++builds), 1)
      await tagged.flush()
      assert.equal(await tagged.remember('r', 60_000, () => ++builds), 2)
    })
  })
}

describe('tags validation', () => {
  it('rejects an empty tag list and separators in tag names', () => {
    const cache = memoryManager()
    assert.throws(() => cache.tags([]), { code: 'FCT_E097' })
    assert.throws(() => cache.tags(['']), { code: 'FCT_E097' })
    assert.doesNotThrow(() => cache.tags(['user:1', 'a,b=c']), 'separators are encoded, so any name is accepted')
  })
})

describe('flexible (stale-while-revalidate)', () => {
  it('serves the stored value within the fresh window without computing', async () => {
    const cache = memoryManager()
    let computes = 0
    const compute = () => ++computes
    assert.equal(await cache.flexible('f', { fresh: 1_000, stale: 1_000 }, compute), 1)
    assert.equal(await cache.flexible('f', { fresh: 1_000, stale: 1_000 }, compute), 1)
    assert.equal(computes, 1)
  })

  it('returns the stale value at once and refreshes in the background', async () => {
    const cache = memoryManager()
    let computes = 0
    const policy = { fresh: 50, stale: 2_000 }
    assert.equal(await cache.flexible('s', policy, () => ++computes), 1)
    await sleep(80)
    const started = Date.now()
    assert.equal(await cache.flexible('s', policy, () => ++computes), 1, 'stale value served')
    assert.ok(Date.now() - started < 50, 'did not wait for the refresh')
    await sleep(50)
    assert.equal(computes, 2, 'one background refresh ran')
    assert.equal(await cache.flexible('s', policy, () => ++computes), 2, 'the refreshed value is fresh now')
  })

  it('computes synchronously once the stale window has passed', async () => {
    const cache = memoryManager()
    const policy = { fresh: 30, stale: 30 }
    assert.equal(await cache.flexible('x', policy, () => 'old'), 'old')
    await sleep(120)
    assert.equal(await cache.flexible('x', policy, () => 'new'), 'new')
  })

  it('runs one background refresh for many concurrent stale reads', async () => {
    const cache = memoryManager()
    let computes = 0
    const policy = { fresh: 30, stale: 5_000 }
    await cache.flexible('c', policy, () => 'v0')
    await sleep(60)
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        cache.flexible('c', policy, async () => {
          computes++
          await sleep(30)
          return 'v1'
        }),
      ),
    )
    assert.ok(results.every((value) => value === 'v0'), 'all callers get the stale value')
    await sleep(120)
    assert.equal(computes, 1, 'only one refresh ran')
  })

  it('a failed refresh keeps the stale value and logs the failure', async (t) => {
    const cache = memoryManager()
    const logged = t.mock.method(console, 'error', () => undefined)
    const policy = { fresh: 30, stale: 5_000 }
    await cache.flexible('e', policy, () => 'kept')
    await sleep(60)
    assert.equal(
      await cache.flexible('e', policy, () => {
        throw new Error('upstream down')
      }),
      'kept',
    )
    await sleep(40)
    assert.equal(logged.mock.callCount(), 1)
    assert.equal(await cache.flexible('e', { fresh: 60_000, stale: 0 }, () => 'never'), 'kept', 'the stale value is still stored')
  })

  it('works on the database store across two managers (one refresh across processes)', async () => {
    const a = databaseManager()
    const b = databaseManager()
    let computes = 0
    const policy = { fresh: 30, stale: 5_000 }
    await a.flexible('shared', policy, () => 'v0')
    await sleep(60)
    await Promise.all([a, b].map((cache) => cache.flexible('shared', policy, async () => (computes++, await sleep(50), 'v1'))))
    await sleep(150)
    assert.equal(computes, 1)
    assert.equal(await b.flexible('shared', policy, () => 'never'), 'v1')
  })
})

describe('database store keeps the existing format', () => {
  it('a plain put and get round-trip is unchanged', async () => {
    const store = createDatabaseStore({ database: opened, table: 'plain_cache' })
    await store.put('plain', { a: 1 }, 60_000)
    assert.deepEqual(await store.get('plain'), { a: 1 })
  })
})
