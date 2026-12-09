import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, databaseQueueDriver, defineJob, queueFeaturesMigration, queueFlowsMigration, queueLimitsMigration, queueMigration } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-queue-flows-'))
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

/** Migrates a fresh SQLite file to the full queue schema, so the flow tables and columns exist. */
async function migrated(name: string): Promise<DatabaseManager> {
  const manager = openFile(name)
  await createMigrator({
    database: manager,
    migrations: { '0001_queue': queueMigration(), '0002_features': queueFeaturesMigration(), '0003_limits': queueLimitsMigration(), '0004_flows': queueFlowsMigration() },
  }).migrate()
  return manager
}

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await tick(5)
  }
}

describe('flows off', () => {
  it('chain and batch need features: true (FCT_E144)', async () => {
    const manager = openFile('flows-off.sqlite')
    await createMigrator({ database: manager, migrations: { '0001_queue': queueMigration() } }).migrate()
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 }) })
    const step = defineJob<number>({ name: 'off.step', handler: () => {} })
    // Without features chain and batch refuse with FCT_E144 instead of being missing.
    const refusedChain = await queue.chain?.([{ job: step }]).catch((error: unknown) => error)
    assert.equal((refusedChain as { code?: string }).code, 'FCT_E144')
    const refusedBatch = await queue.batch?.([{ job: step }]).catch((error: unknown) => error)
    assert.equal((refusedBatch as { code?: string }).code, 'FCT_E144')
  })
})

describe('fake chains and batches', () => {
  it('records chains and batches, runs them in order, and the assertions find them', async () => {
    const fake = (await import('../src/index.ts')).fake()
    const seen: string[] = []
    const a = defineJob<number>({ name: 'fake.a', handler: (n) => { seen.push(`a${n}`) } })
    const b = defineJob<number>({ name: 'fake.b', handler: (n) => { seen.push(`b${n}`) } })
    const done = defineJob<{ batchId?: string }>({ name: 'fake.done', handler: () => { seen.push('done') } })
    await fake.chain?.([{ job: a, payload: 1 }, { job: b, payload: 2 }])
    await fake.batch?.([{ job: a, payload: 3 }], { name: 'nightly', finally: { job: done } })
    fake.assertChained(['fake.a', 'fake.b'])
    fake.assertBatched((batch) => batch.name === 'nightly' && batch.total === 1)
    await fake.run?.()
    assert.deepEqual(seen, ['a1', 'b2', 'a3', 'done'])
  })
})

describe('chains [sqlite]', () => {
  it('runs the steps in order, each with its own payload', async () => {
    const manager = await migrated('chain-order.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: string[] = []
    const first = defineJob<{ n: number }>({ name: 'chain.first', handler: (payload) => { seen.push(`first:${payload.n}`) } })
    const second = defineJob<{ n: number }>({ name: 'chain.second', handler: (payload) => { seen.push(`second:${payload.n}`) } })
    const third = defineJob<{ n: number }>({ name: 'chain.third', handler: (payload) => { seen.push(`third:${payload.n}`) } })
    await queue.chain?.([
      { job: first, payload: { n: 1 } },
      { job: second, payload: { n: 2 } },
      { job: third, payload: { n: 3 } },
    ])
    await queue.work({ maxJobs: 3, pollMs: 5 })
    assert.deepEqual(seen, ['first:1', 'second:2', 'third:3'])
  })

  it('a failing step stops the chain and dispatches the catch with the failure', async () => {
    const manager = await migrated('chain-fail.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: string[] = []
    const boom = defineJob<{ n: number }>({ name: 'chainf.boom', retries: 0, handler: () => { throw new Error('step broke') } })
    const after2 = defineJob<{ n: number }>({ name: 'chainf.after', handler: () => { seen.push('after') } })
    const handled = defineJob<{ failedJob?: string; error?: string }>({ name: 'chainf.catch', handler: (payload) => { seen.push(`catch:${payload.failedJob}:${payload.error}`) } })
    await queue.chain?.([{ job: boom, payload: { n: 1 } }, { job: after2, payload: { n: 2 } }], { catch: { job: handled, payload: {} } })
    await queue.work({ maxJobs: 2, pollMs: 5 })
    assert.deepEqual(seen, ['catch:chainf.boom:step broke'])
  })
})

// The batch option is named `then`, as the brief requires, so these tests pass `then:` on purpose.
// oxlint-disable unicorn/no-thenable
describe('batches [sqlite]', () => {
  it('a batch of three fires then and finally once each, and reports progress', async () => {
    const manager = await migrated('batch-three.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: string[] = []
    const work = defineJob<{ n: number }>({ name: 'b3.work', handler: (payload) => { seen.push(`work:${payload.n}`) } })
    const then = defineJob<{ batchId?: string }>({ name: 'b3.then', handler: () => { seen.push('then') } })
    const finallyJob = defineJob<{ batchId?: string }>({ name: 'b3.finally', handler: () => { seen.push('finally') } })
    const batch = await queue.batch?.(
      [{ job: work, payload: { n: 1 } }, { job: work, payload: { n: 2 } }, { job: work, payload: { n: 3 } }],
      { then: { job: then }, finally: { job: finallyJob } },
    )
    assert.ok(batch)
    assert.equal(batch.total, 3)
    const before = await queue.findBatch?.(batch.id)
    assert.equal(before?.pending, 3)
    assert.equal(before?.progress, 0)
    await queue.work({ maxJobs: 5, pollMs: 5 })
    assert.equal(seen.filter((entry) => entry === 'then').length, 1)
    assert.equal(seen.filter((entry) => entry === 'finally').length, 1)
    const finishedStatus = await queue.findBatch?.(batch.id)
    assert.equal(finishedStatus?.progress, 100)
    assert.equal(typeof finishedStatus?.finishedAt, 'number')
  })

  it('one failure with allowFailures off: catch once at the first failure, then not, finally once', async () => {
    const manager = await migrated('batch-fail.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: string[] = []
    const ok = defineJob<{ n: number }>({ name: 'bf.ok', handler: () => {} })
    const bad = defineJob<{ n: number }>({ name: 'bf.bad', retries: 0, handler: () => { throw new Error('nope') } })
    const then = defineJob<{ batchId?: string }>({ name: 'bf.then', handler: () => { seen.push('then') } })
    const catchJob = defineJob<{ batchId?: string }>({ name: 'bf.catch', handler: () => { seen.push('catch') } })
    const finallyJob = defineJob<{ batchId?: string }>({ name: 'bf.finally', handler: () => { seen.push('finally') } })
    await queue.batch?.(
      [{ job: ok, payload: { n: 1 } }, { job: bad, payload: { n: 2 } }, { job: ok, payload: { n: 3 } }],
      { then: { job: then }, catch: { job: catchJob }, finally: { job: finallyJob } },
    )
    // Three batch jobs, then catch and finally: five processed jobs in all.
    await queue.work({ maxJobs: 5, pollMs: 5 })
    assert.equal(seen.filter((entry) => entry === 'catch').length, 1)
    assert.equal(seen.filter((entry) => entry === 'then').length, 0)
    assert.equal(seen.filter((entry) => entry === 'finally').length, 1)
  })

  it('allowFailures true: then runs even though one job failed', async () => {
    const manager = await migrated('batch-allow.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: string[] = []
    const ok = defineJob<{ n: number }>({ name: 'ba.ok', handler: () => {} })
    const bad = defineJob<{ n: number }>({ name: 'ba.bad', retries: 0, handler: () => { throw new Error('nope') } })
    const then = defineJob<{ batchId?: string }>({ name: 'ba.then', handler: () => { seen.push('then') } })
    await queue.batch?.(
      [{ job: ok, payload: { n: 1 } }, { job: bad, payload: { n: 2 } }],
      { then: { job: then }, allowFailures: true },
    )
    await queue.work({ maxJobs: 3, pollMs: 5 })
    assert.deepEqual(seen, ['then'])
  })

  it('two workers completing batch jobs at once fire each callback exactly once, and pending never goes negative', async () => {
    const manager = await migrated('batch-race.sqlite')
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    let thenCount = 0
    let finallyCount = 0
    const work = defineJob<{ n: number }>({ name: 'race.work', handler: async () => { await tick(2) } })
    const then = defineJob<{ batchId?: string }>({ name: 'race.then', handler: () => { thenCount++ } })
    const finallyJob = defineJob<{ batchId?: string }>({ name: 'race.finally', handler: () => { finallyCount++ } })
    const steps = Array.from({ length: 12 }, (_, n) => ({ job: work, payload: { n } }))
    const batch = await queue.batch?.(steps, { then: { job: then }, finally: { job: finallyJob } })
    assert.ok(batch)
    const controller = new AbortController()
    const loops = Promise.all([
      queue.work({ concurrency: 3, signal: controller.signal, pollMs: 5 }),
      queue.work({ signal: controller.signal, pollMs: 5 }),
    ])
    await waitFor(() => thenCount >= 1 && finallyCount >= 1, 'the batch callbacks')
    await tick(60)
    controller.abort()
    await loops
    assert.equal(thenCount, 1)
    assert.equal(finallyCount, 1)
    const status = await queue.findBatch?.(batch.id)
    assert.equal(status?.pending, 0)
    assert.equal(status?.progress, 100)
  })

  it('cancelBatch deletes the pending jobs and stops the callbacks, except finally', async () => {
    const manager = await migrated('batch-cancel.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: string[] = []
    const work = defineJob<{ n: number }>({ name: 'cancel.work', handler: () => {} })
    const then = defineJob<{ batchId?: string }>({ name: 'cancel.then', handler: () => { seen.push('then') } })
    const finallyJob = defineJob<{ batchId?: string }>({ name: 'cancel.finally', handler: () => { seen.push('finally') } })
    const batch = await queue.batch?.(
      [{ job: work, payload: { n: 1 } }, { job: work, payload: { n: 2 } }, { job: work, payload: { n: 3 } }],
      { then: { job: then }, finally: { job: finallyJob } },
    )
    assert.ok(batch)
    const removed = await queue.cancelBatch?.(batch.id)
    assert.equal(removed, 3)
    // Cancel deletes the three pending jobs and dispatches only `finally`: one job to run, no `then`.
    await queue.work({ maxJobs: 1, pollMs: 5 })
    assert.deepEqual(seen, ['finally'])
    const status = await queue.findBatch?.(batch.id)
    assert.equal(typeof status?.cancelledAt, 'number')
  })

  it('a job already running when its batch is cancelled dispatches no then and no second finally', async () => {
    const manager = await migrated('batch-cancel-running.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started = false
    const work = defineJob<{ n: number }>({ name: 'running.work', handler: async () => { started = true; await gate } })
    const then = defineJob<{ batchId?: string }>({ name: 'running.then', handler: () => { seen.push('then') } })
    const finallyJob = defineJob<{ batchId?: string }>({ name: 'running.finally', handler: () => { seen.push('finally') } })
    const batch = await queue.batch?.([{ job: work, payload: { n: 1 } }], { then: { job: then }, finally: { job: finallyJob } })
    assert.ok(batch)
    const running = queue.work({ maxJobs: 1, pollMs: 5 })
    await waitFor(() => started, 'the batch job to start')
    // The only job is reserved, so cancel deletes nothing and dispatches `finally` once.
    assert.equal(await queue.cancelBatch?.(batch.id), 0)
    release()
    await running
    // The running job finished after the cancel: it must not add `then` or another `finally`.
    await queue.work({ once: true, pollMs: 5 })
    await queue.work({ once: true, pollMs: 5 })
    assert.deepEqual(seen, ['finally'])
  })
})
// oxlint-enable unicorn/no-thenable
