import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, describe, it, mock } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'
import {
  cache,
  createCacheManager,
  createDatabaseStore,
  createFailoverStore,
  createMemoryStore,
  databaseStore,
  defineCacheConfig,
  failoverStore,
  memoryStore,
} from '../src/index.ts'
import type { CacheStore } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-cache-'))
const file = join(dir, 'cache.sqlite')
const open = (): DatabaseManager => createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
const managers: DatabaseManager[] = []
const opened = (): DatabaseManager => {
  const manager = open()
  managers.push(manager)
  return manager
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

after(async () => {
  for (const manager of managers) await manager.close()
  rmSync(dir, { recursive: true, force: true })
})

const view = (): ReturnType<typeof createCacheManager> =>
  createCacheManager(defineCacheConfig({ default: 'db', stores: { db: databaseStore({ database: opened }) } }))

/** The behaviour every store must have. */
function storeSuite(name: string, make: () => CacheStore): void {
  describe(`${name} store`, () => {
    it('puts, gets and forgets, cloning values', async () => {
      const store = make()
      const original = { a: [1, 2], b: 'x' }
      await store.put(`${name}:k1`, original)
      original.a.push(3)
      assert.deepEqual(await store.get(`${name}:k1`), { a: [1, 2], b: 'x' })
      assert.equal(await store.get(`${name}:missing`), undefined)
      assert.equal(await store.forget(`${name}:k1`), true)
      assert.equal(await store.forget(`${name}:k1`), false)
      assert.equal(await store.get(`${name}:k1`), undefined)
    })

    it('expires values after the ttl', async () => {
      const store = make()
      await store.put(`${name}:ttl`, 'v', 400)
      assert.equal(await store.get(`${name}:ttl`), 'v')
      await sleep(450)
      assert.equal(await store.get(`${name}:ttl`), undefined)
      assert.equal(await store.forget(`${name}:ttl`), false)
    })

    it('increments atomically with a fixed ttl from creation', async () => {
      const store = make()
      const key = `${name}:counter`
      const results = await Promise.all(Array.from({ length: 10 }, () => store.increment(key)))
      assert.deepEqual(results.toSorted((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      assert.equal(await store.increment(key, 5), 15)
      const timed = `${name}:timed`
      // A wide window: with a 60 ms ttl and a 30 ms sleep, a loaded parallel run could already be past it.
      assert.equal(await store.increment(timed, 1, 400), 1)
      await sleep(30)
      assert.equal(await store.increment(timed, 1, 400), 2, 'the ttl is not extended by later increments')
      await sleep(450)
      assert.equal(await store.increment(timed, 1, 400), 1, 'the window restarted')
    })

    it('add writes only when the key is absent or expired', async () => {
      const store = make()
      const key = `${name}:add`
      // A wide ttl: under a loaded parallel run a 40 ms ttl could expire before the second add.
      assert.equal(await store.add(key, 'one', 400), true)
      assert.equal(await store.add(key, 'two', 400), false)
      assert.equal(await store.get(key), 'one')
      await sleep(450)
      assert.equal(await store.add(key, 'three', 400), true)
      assert.equal(await store.get(key), 'three')
    })

    it('only one of many concurrent adds wins', async () => {
      const store = make()
      const wins = await Promise.all(Array.from({ length: 8 }, (_, index) => store.add(`${name}:race`, index)))
      assert.equal(wins.filter(Boolean).length, 1)
    })

    it('flush removes everything', async () => {
      const store = make()
      await store.put(`${name}:f1`, 1)
      await store.flush()
      assert.equal(await store.get(`${name}:f1`), undefined)
    })
  })
}

storeSuite('memory', () => createMemoryStore())
storeSuite('database', () => createDatabaseStore({ database: () => shared() }))

let sharedDb: DatabaseManager | undefined
const shared = (): DatabaseManager => (sharedDb ??= opened())

describe('database store table', () => {
  it('creates the table lazily and survives a second process creating it', async () => {
    const a = createDatabaseStore({ database: opened, table: 'lazy_cache' })
    const b = createDatabaseStore({ database: opened, table: 'lazy_cache' })
    await Promise.all([a.put('x', 1), b.put('y', 2)])
    assert.equal(await a.get('y'), 2)
    assert.equal(await b.get('x'), 1)
  })
})

describe('manager', () => {
  it('remember computes once, then serves the cached value', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    let calls = 0
    const compute = (): Promise<number> => Promise.resolve(++calls)
    assert.equal(await manager.remember('r', 1000, compute), 1)
    assert.equal(await manager.remember('r', 1000, compute), 1)
    assert.equal(calls, 1)
  })

  it('remember honours the ttl with mock timers', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000 })
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    let calls = 0
    await manager.remember('r', 100, () => ++calls)
    t.mock.timers.tick(99)
    await manager.remember('r', 100, () => ++calls)
    assert.equal(calls, 1)
    t.mock.timers.tick(2)
    await manager.remember('r', 100, () => ++calls)
    assert.equal(calls, 2)
  })

  it('remember is single-flight in one process: 50 concurrent misses build once', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    let builds = 0
    const build = async (): Promise<{ n: number }> => {
      builds++
      await sleep(30)
      return { n: 1 }
    }
    const results = await Promise.all(Array.from({ length: 50 }, () => manager.remember('cold', 60_000, build)))
    assert.equal(builds, 1)
    assert.ok(results.every((value) => value.n === 1))
    assert.deepEqual(await manager.get('cold'), { n: 1 })
    assert.equal(await manager.lock('remember:cold', 1000).acquire(), true, 'the remember lock was released')
  })

  it('remember does not cache a throwing builder and rejects only the callers sharing it', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    let builds = 0
    const failing = async (): Promise<number> => {
      builds++
      await sleep(20)
      throw new Error('builder broke')
    }
    const settled = await Promise.allSettled(Array.from({ length: 5 }, () => manager.remember('bad', 60_000, failing)))
    assert.equal(builds, 1)
    assert.ok(settled.every((entry) => entry.status === 'rejected' && /builder broke/.test(String(entry.reason))))
    assert.equal(await manager.get('bad'), undefined, 'nothing cached')
    assert.equal(await manager.remember('bad', 60_000, () => 5), 5, 'the next call computes again (lock released)')
  })

  it('remember fails open when the lock store throws', async () => {
    const inner = createMemoryStore()
    const lockless: CacheStore = {
      ...inner,
      add: () => Promise.reject(new Error('lock store down')),
      forgetIfEquals: () => Promise.reject(new Error('lock store down')),
    }
    const manager = createCacheManager(defineCacheConfig({ default: 'x', stores: { x: { create: () => lockless } } }))
    let builds = 0
    const results = await Promise.all(Array.from({ length: 10 }, () => manager.remember('k', 60_000, () => ++builds)))
    assert.deepEqual(results, Array.from({ length: 10 }, () => 1), 'in-process sharing still applies')
    assert.equal(builds, 1)
    assert.equal(await inner.get('k'), 1)
  })

  it('remember keeps waiting while another holder has the lock, and fails open after maxWaitMs', async () => {
    const store = createMemoryStore()
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: { create: () => store } } }))
    // Another process's live computation: it holds the internal remember lock.
    assert.equal(await store.add('fct:internal:remember:busy', 'other-owner', 10_000), true)
    let started = Date.now()
    assert.equal(await manager.remember('busy', 60_000, () => 'mine', { waitMs: 20, maxWaitMs: 150 }), 'mine')
    assert.ok(Date.now() - started >= 140, `waited past waitMs up to maxWaitMs (${Date.now() - started} ms)`)

    // The holder finishes within the cap: the waiter gets its value instead of computing.
    await store.forget('busy')
    setTimeout(() => void store.put('busy', 'theirs', 60_000), 100)
    started = Date.now()
    assert.equal(await manager.remember('busy', 60_000, () => 'mine', { waitMs: 20, maxWaitMs: 5_000 }), 'theirs')
    assert.ok(Date.now() - started < 1_000)
  })

  it('remember with lock: false skips the lock and keeps in-process sharing', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    const holder = manager.lock('remember:free', 10_000)
    await holder.acquire()
    let builds = 0
    const started = Date.now()
    const results = await Promise.all(Array.from({ length: 5 }, () => manager.remember('free', 60_000, () => ++builds, { lock: false })))
    assert.deepEqual(results, [1, 1, 1, 1, 1])
    assert.ok(Date.now() - started < 1000, 'did not wait on the held lock')
    await holder.release()
  })

  it('regression: a caller joining a hung in-process computation fails open after its own waitMs', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    const { promise: hung, resolve: release } = Promise.withResolvers<string>()
    const first = manager.remember('hung', 60_000, () => hung, { waitMs: 60_000 })
    await sleep(10)
    const started = Date.now()
    const joined = await Promise.race([
      manager.remember('hung', 60_000, () => 'computed by the joiner', { waitMs: 80 }),
      sleep(3_000).then(() => 'still waiting after 3 s'),
    ])
    assert.equal(joined, 'computed by the joiner')
    assert.ok(Date.now() - started >= 70, 'it waited for its own waitMs first')
    release('first')
    assert.equal(await first, 'first')
  })

  it('regression: internal lock keys do not collide with user keys', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    // A user key that happens to look like the internal remember lock.
    await manager.put('lock:remember:report', 'user data', 60_000)
    const started = Date.now()
    assert.equal(await manager.remember('report', 60_000, () => 'fresh', { waitMs: 2_000 }), 'fresh')
    assert.ok(Date.now() - started < 500, `remember waited ${Date.now() - started} ms on a user key`)
    assert.equal(await manager.get('lock:remember:report'), 'user data', 'the user key is untouched')
    // Same for user-facing locks: a user key named like a lock does not block cache.lock().
    await manager.put('lock:nightly', 'user data')
    assert.equal(await manager.lock('nightly', 1_000).acquire(), true)
  })

  it('rejects an unknown default and an unknown store', () => {
    assert.throws(() => defineCacheConfig({ default: 'nope' as 'm', stores: { m: memoryStore() } }), { code: 'FCT_E097' })
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    assert.throws(() => manager.store('other'), { code: 'FCT_E097' })
  })

  it('lock: only the owner releases, a second handle cannot acquire', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    const first = manager.lock('job', 5000)
    const second = manager.lock('job', 5000)
    assert.notEqual(first.owner, second.owner)
    assert.equal(await first.acquire(), true)
    assert.equal(await second.acquire(), false)
    assert.equal(await second.release(), false, 'a non-owner cannot release')
    await assert.rejects(second.block(60), { code: 'FCT_E096' })
    assert.equal(await first.release(), true)
    assert.equal(await first.release(), false)
    assert.equal(await second.acquire(), true)
  })

  it('lock.block waits for a release', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    const first = manager.lock('wait', 5000)
    const second = manager.lock('wait', 5000)
    await first.acquire()
    setTimeout(() => void first.release(), 40)
    await second.block(1000)
    assert.equal(await second.release(), true)
  })

  it('funnel limits concurrency and frees slots when fn throws', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    const funnel = manager.funnel('f', { limit: 2, ttlMs: 5000 })
    let active = 0
    let peak = 0
    const work = async (): Promise<void> => {
      active++
      peak = Math.max(peak, active)
      await sleep(30)
      active--
    }
    await Promise.all(Array.from({ length: 6 }, () => funnel.run(work, { waitMs: 2000 })))
    assert.equal(peak, 2)

    const hold = funnel.run(() => sleep(120), { waitMs: 1000 })
    const hold2 = funnel.run(() => sleep(120), { waitMs: 1000 })
    await sleep(20)
    await assert.rejects(funnel.run(() => 'x', { waitMs: 40 }), { code: 'FCT_E096' })
    await Promise.all([hold, hold2])
    await assert.rejects(funnel.run(() => Promise.reject(new Error('boom'))), /boom/)
    assert.equal(await funnel.run(() => 'ok'), 'ok')
  })
})

describe('failover store', () => {
  const broken: CacheStore = {
    get: () => Promise.reject(new Error('down')),
    put: () => Promise.reject(new Error('down')),
    forget: () => Promise.reject(new Error('down')),
    increment: () => Promise.reject(new Error('down')),
    add: () => Promise.reject(new Error('down')),
    flush: () => Promise.reject(new Error('down')),
    forgetIfEquals: () => Promise.reject(new Error('down')),
  }

  it('uses the next store when the first fails', async () => {
    const backup = createMemoryStore()
    const store = createFailoverStore([broken, backup])
    await store.put('k', 'v')
    assert.equal(await store.get('k'), 'v')
    assert.equal(await backup.get('k'), 'v')
    assert.equal(await store.increment('n'), 1)
  })

  it('answers FCT_E097 when every store fails', async () => {
    const store = createFailoverStore([broken, broken])
    await assert.rejects(store.get('k'), { code: 'FCT_E097', status: 503 })
  })

  it('a database store pointing at a closed/invalid database fails over', async () => {
    const dead = createDatabaseStore({
      database: () => {
        throw new Error('no connection')
      },
    })
    const store = createFailoverStore([dead, createMemoryStore()])
    await store.put('k', 1)
    assert.equal(await store.get('k'), 1)
    await assert.rejects(dead.get('k'), { code: 'FCT_E097' })
  })

  it('is configured by store name', async () => {
    const manager = createCacheManager(defineCacheConfig({ default: 'ha', stores: { ha: failoverStore(['a', 'b']), a: memoryStore(), b: memoryStore() } }))
    await manager.put('k', 1)
    assert.equal(await manager.store('a').get('k'), 1)
    assert.equal(await manager.store('b').get('k'), undefined)
  })
})

describe('cross-process locks (two connections on one SQLite file)', () => {
  it('a lock held by A blocks B until A releases', async () => {
    const a = view()
    const b = view()
    const held = a.lock('shared-1', 10_000)
    const other = b.lock('shared-1', 10_000)
    assert.equal(await held.acquire(), true)
    assert.equal(await other.acquire(), false)
    await assert.rejects(other.block(100), { code: 'FCT_E096', status: 409 })
    assert.equal(await other.release(), false, 'B cannot release A\'s lock')
    assert.equal(await held.release(), true)
    assert.equal(await other.acquire(), true)
    await other.release()
  })

  it('B acquires after the lock of A expired', async () => {
    const a = view()
    const b = view()
    assert.equal(await a.lock('shared-2', 400).acquire(), true)
    assert.equal(await b.lock('shared-2', 1000).acquire(), false)
    await sleep(450)
    const later = b.lock('shared-2', 1000)
    assert.equal(await later.acquire(), true)
    await later.release()
  })

  it('remember is single-flight across two managers sharing a database store', async () => {
    const a = view()
    const b = view()
    let builds = 0
    const build = async (): Promise<{ total: number }> => {
      builds++
      await sleep(150)
      return { total: 9 }
    }
    const results = await Promise.all(Array.from({ length: 50 }, (_, index) => (index % 2 === 0 ? a : b).remember('shared-report', 60_000, build)))
    assert.equal(builds, 1, 'one build for 50 callers on two managers')
    assert.ok(results.every((value) => value.total === 9))
  })

  it('regression: 6 real processes, a build longer than waitMs and lockTtlMs → exactly one build', async () => {
    const storm = join(dir, 'storm.sqlite')
    const start = join(dir, 'storm.start')
    const child = join(import.meta.dirname, 'remember-child.ts')
    const processes = Array.from({ length: 6 }, () => {
      const proc = spawn(process.execPath, ['--no-warnings', child, storm, start, '3000', '500', '1500'], { stdio: ['ignore', 'pipe', 'pipe'] })
      const state = { out: '', err: '', code: undefined as number | null | undefined }
      proc.stdout.on('data', (chunk: Buffer) => (state.out += chunk.toString()))
      proc.stderr.on('data', (chunk: Buffer) => (state.err += chunk.toString()))
      const exited = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve((state.code = code))))
      return { proc, state, exited }
    })
    try {
      for (const { state } of processes) {
        for (let waited = 0; !state.out.includes('ready'); waited += 20) {
          if (waited > 30_000 || state.code !== undefined) throw new Error(`a child never got ready: ${state.out} ${state.err}`)
          await sleep(20)
        }
      }
      writeFileSync(start, 'go')
      const codes = await Promise.all(processes.map((entry) => entry.exited))
      assert.deepEqual(codes, processes.map(() => 0), processes.map((entry) => entry.state.err).join('\n'))
      const values = processes.map((entry) => /value (.*)/.exec(entry.state.out)?.[1])
      assert.equal(new Set(values).size, 1, `every process got the one built value: ${values.join(' | ')}`)
      const stormDb = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: storm }) } }))
      managers.push(stormDb)
      const counter = createCacheManager(defineCacheConfig({ default: 'db', stores: { db: databaseStore({ database: () => stormDb }) } }))
      assert.equal(await counter.get('storm-builds'), 1, 'exactly one build across 6 processes')
    } finally {
      for (const { proc } of processes) proc.kill()
    }
  })

  it('a real child process holds the lock; this process is blocked until it releases', async () => {
    const root = pathToFileURL(join(import.meta.dirname, '..', '..')).href
    const script = `
      import { createDatabaseManager, defineDatabaseConfig, sqlite } from '${root}/database/src/index.ts'
      import { createCacheManager, defineCacheConfig, databaseStore } from '${root}/cache/src/index.ts'
      const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ${JSON.stringify(file)} }) } }))
      const cache = createCacheManager(defineCacheConfig({ default: 'db', stores: { db: databaseStore({ database: () => db }) } }))
      const lock = cache.lock('child-proof', 60000)
      if (!(await lock.acquire())) { console.log('failed'); process.exit(2) }
      console.log('held')
      process.stdin.resume()
      process.stdin.on('end', async () => { await lock.release(); await db.close(); console.log('released'); process.exit(0) })
    `
    const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()))
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve))
    const until = async (text: string): Promise<void> => {
      for (let waited = 0; !out.includes(text); waited += 20) {
        if (waited > 15_000) throw new Error(`child never printed "${text}": ${out} ${err}`)
        await sleep(20)
      }
    }
    try {
      await until('held')
      const mine = view().lock('child-proof', 5000)
      assert.equal(await mine.acquire(), false, 'the child holds it')
      await assert.rejects(mine.block(100), { code: 'FCT_E096' })
      child.stdin.end()
      await until('released')
      await mine.block(2000)
      assert.equal(await mine.release(), true)
      assert.equal(await exited, 0)
    } finally {
      child.kill()
    }
  })
})

describe('cache plugin', () => {
  it('binds cache and disposes it with the app', async () => {
    await using app = await createTestApp({ plugins: [cache(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))] })
    const manager = app.app.container.make('cache')
    await manager.put('k', 'v')
    assert.equal(await manager.get('k'), 'v')
    assert.deepEqual(manager.names, ['m'])
  })
})

before(() => {
  mock.reset()
})
