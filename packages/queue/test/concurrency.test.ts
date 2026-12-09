import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, createQueueFeatureTables, createQueueTables, databaseQueueDriver, defineJob, queueFeaturesMigration, queueLimitsMigration, queueMigration } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-queue-concurrency-'))
const managers: DatabaseManager[] = []
const openFile = (name: string): DatabaseManager => {
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, name) }) } }))
  managers.push(manager)
  return manager
}
after(async () => {
  for (const manager of managers) await manager.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A deferred promise: a handler waits on it, so the test controls when jobs finish. */
function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

/** Polls `check` until it holds, failing after `timeoutMs` so a stuck loop fails the test instead of hanging it. */
async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await tick(5)
  }
}

describe('defineJob limits', () => {
  it('validates concurrency and rateLimit', () => {
    assert.throws(() => defineJob({ name: 'c0', handler: () => {}, concurrency: 0 }), RangeError)
    assert.throws(() => defineJob({ name: 'c1', handler: () => {}, concurrency: 1.5 }), RangeError)
    assert.throws(() => defineJob({ name: 'r0', handler: () => {}, rateLimit: { max: 0, perMs: 1000 } }), RangeError)
    assert.throws(() => defineJob({ name: 'r1', handler: () => {}, rateLimit: { max: 2, perMs: 0 } }), RangeError)
    const ok = defineJob({ name: 'ok', handler: () => {}, concurrency: 2, rateLimit: { max: 2, perMs: 1000 } })
    assert.equal(ok.concurrency, 2)
    assert.deepEqual(ok.rateLimit, { max: 2, perMs: 1000 })
  })
})

describe('worker concurrency [sqlite]', () => {
  it('concurrency 1 runs jobs in order, one at a time', async () => {
    const manager = openFile('sequential.sqlite')
    await createQueueTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const order: number[] = []
    let running = 0
    let maxRunning = 0
    const job = defineJob<number>({ name: 'seq', handler: async (n) => { running++; maxRunning = Math.max(maxRunning, running); order.push(n); await tick(1); running-- } })
    for (let n = 1; n <= 3; n++) await queue.dispatch(job, n)
    const result = await queue.work({ once: false, maxJobs: 3, pollMs: 5 })
    assert.equal(result.processed, 3)
    assert.deepEqual(order, [1, 2, 3])
    assert.equal(maxRunning, 1)
  })

  it('concurrency 3 runs three handlers at once and never exceeds maxJobs', async () => {
    const manager = openFile('parallel.sqlite')
    await createQueueTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const gate = deferred()
    let running = 0
    let maxRunning = 0
    const job = defineJob<number>({ name: 'par', handler: async () => { running++; maxRunning = Math.max(maxRunning, running); await gate.promise; running-- } })
    for (let n = 1; n <= 5; n++) await queue.dispatch(job, n)
    const work = queue.work({ concurrency: 3, maxJobs: 5, pollMs: 5 })
    await tick(60)
    assert.equal(maxRunning, 3)
    gate.resolve()
    const result = await work
    assert.equal(result.processed, 5)
    assert.equal(maxRunning, 3)
  })

  it('an abort stops new reservations and waits for the jobs already running', async () => {
    const manager = openFile('abort.sqlite')
    await createQueueTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const gate = deferred()
    let finished = 0
    const job = defineJob<number>({ name: 'abort', handler: async () => { await gate.promise; finished++ } })
    for (let n = 1; n <= 4; n++) await queue.dispatch(job, n)
    const controller = new AbortController()
    const work = queue.work({ concurrency: 2, signal: controller.signal, pollMs: 5 })
    await tick(30)
    controller.abort()
    gate.resolve()
    const result = await work
    assert.equal(result.processed, 2)
    assert.equal(finished, 2)
  })

  it('rejects an out-of-range concurrency', async () => {
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => openFile('range.sqlite'), visibilityMs: 60_000 }) })
    await assert.rejects(queue.work({ concurrency: 0 }), RangeError)
    await assert.rejects(queue.work({ concurrency: 257 }), RangeError)
  })
})

describe('per-job limits [sqlite]', () => {
  it('concurrency 1 across two loops on one database never overlaps the job', async () => {
    const manager = openFile('limit-concurrency.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    let running = 0
    let maxRunning = 0
    const job = defineJob<number>({ name: 'solo', concurrency: 1, handler: async () => { running++; maxRunning = Math.max(maxRunning, running); await tick(10); running-- } })
    for (let n = 1; n <= 4; n++) await queue.dispatch(job, n)
    // The two loops share the four jobs, so each stops once the jobs are gone rather than waiting for its own maxJobs.
    const controller = new AbortController()
    const loops = Promise.all([queue.work({ signal: controller.signal, pollMs: 5 }), queue.work({ signal: controller.signal, pollMs: 5 })])
    await waitFor(async () => (await queue.size()) === 0 && maxRunning >= 1, 'the shared jobs to finish')
    await tick(30)
    controller.abort()
    const [a, b] = await loops
    assert.equal(a.processed + b.processed, 4)
    assert.equal(maxRunning, 1)
  })

  it('rateLimit {max 2, perMs 1000}: two starts admitted, the third throttled, then a new window', async () => {
    const manager = openFile('rate.sqlite')
    await createMigrator({ database: manager, migrations: { '0001_queue': queueMigration(), '0002_features': queueFeaturesMigration(), '0003_limits': queueLimitsMigration() } }).migrate()
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const rate = { max: 2, perMs: 1000 }
    const reserved = async (name: string) => {
      await driver.push({ name, queue: 'default', payload: null, availableAt: 0 })
      return driver.reserve('default', 'w', 0)
    }
    const first = await reserved('limited')
    const second = await reserved('limited')
    const third = await reserved('limited')
    assert.ok(first && second && third)
    assert.equal(await driver.admit?.(first, { rateLimit: rate }, 100), true)
    assert.equal(await driver.admit?.(second, { rateLimit: rate }, 200), true)
    assert.equal(await driver.admit?.(third, { rateLimit: rate }, 300), false)
    assert.equal(await driver.admit?.(third, { rateLimit: rate }, 1200), true)
  })

  it('a throttled job keeps its attempt count', async () => {
    const manager = openFile('attempts.sqlite')
    await createMigrator({ database: manager, migrations: { '0001_queue': queueMigration(), '0002_features': queueFeaturesMigration(), '0003_limits': queueLimitsMigration() } }).migrate()
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    await driver.push({ name: 'thr', queue: 'default', payload: null, availableAt: 0 })
    // Reserve, fail the attempt, and put it back: now it has one attempt used.
    const firstRun = await driver.reserve('default', 'w', 0)
    assert.ok(firstRun)
    await driver.release(firstRun, 0)
    // Reserve again (attempts 2 counted), then throttle it with a refund: the count must return to 1, not 2.
    const throttled = await driver.reserve('default', 'w', 0)
    assert.ok(throttled)
    await driver.release(throttled, 0, { refund: true })
    const stored = await manager.query<{ attempts: number }>('select attempts from factoria_jobs')
    assert.equal(stored.rows[0]?.attempts, 1)
  })
})
