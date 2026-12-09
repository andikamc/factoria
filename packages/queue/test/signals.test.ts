import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, databaseQueueDriver, defineJob, queueFeaturesMigration, queueFlowsMigration, queueLimitsMigration, queueMigration, queueSignalsMigration } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-queue-signals-'))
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

/** A fresh SQLite file with the full queue schema, signals included. */
async function migrated(name: string): Promise<DatabaseManager> {
  const manager = openFile(name)
  await createMigrator({
    database: manager,
    migrations: {
      '0001_queue': queueMigration(),
      '0002_features': queueFeaturesMigration(),
      '0003_limits': queueLimitsMigration(),
      '0004_flows': queueFlowsMigration(),
      '0005_signals': queueSignalsMigration(),
    },
  }).migrate()
  return manager
}

describe('waitForSignal', () => {
  it('a signal sent before the wait is returned at once, with no park', async () => {
    const manager = await migrated('before.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const seen: unknown[] = []
    const job = defineJob<{ id: number }>({
      name: 'sig.before',
      handler: async (_payload, ctx) => {
        seen.push(await ctx.waitForSignal?.('paid'))
      },
    })
    await queue.dispatch(job, { id: 1 })
    const jobRow = (await manager.query<{ id: number }>('select id from factoria_jobs')).rows[0]
    assert.ok(jobRow)
    assert.equal(await queue.signal?.(jobRow.id, 'paid', { amount: 5 }), true)
    await queue.work({ maxJobs: 1, pollMs: 5 })
    assert.deepEqual(seen, [{ amount: 5 }])
  })

  it('a signal sent after the wait parks the job without burning an attempt, and the signal resumes it', async () => {
    const manager = await migrated('after.sqlite')
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const seen: unknown[] = []
    const job = defineJob<{ id: number }>({
      name: 'sig.after',
      handler: async (_payload, ctx) => {
        seen.push(await ctx.waitForSignal?.('shipped'))
      },
    })
    await queue.dispatch(job, { id: 2 })
    // First run: no signal yet, so the job parks. A parked run is not processed, so `once` (one reserve, then return)
    // is the right bound here: `maxJobs` would wait for a processed job that never comes.
    const parked = await queue.work({ once: true, pollMs: 5 })
    assert.equal(parked.processed, 0)
    const row = (await manager.query<{ id: number; attempts: number; reserved_at: number | null }>('select id, attempts, reserved_at from factoria_jobs')).rows[0]
    assert.ok(row)
    assert.equal(row.attempts, 0, 'parking must not burn the attempt')
    assert.equal(row.reserved_at, null)
    // The signal arrives, and the job runs again from the top with the payload.
    assert.equal(await queue.signal?.(row.id, 'shipped', { carrier: 'dhl' }), true)
    const done = await queue.work({ maxJobs: 1, pollMs: 5 })
    assert.equal(done.processed, 1)
    assert.deepEqual(seen, [{ carrier: 'dhl' }])
  })

  it('a timed wait that gets no signal fails with FCT_E145 on the re-run and then follows the retries', async () => {
    const manager = await migrated('timeout.sqlite')
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const job = defineJob<{ id: number }>({
      name: 'sig.timeout',
      retries: 1,
      backoff: [0],
      handler: async (_payload, ctx) => {
        await ctx.waitForSignal?.('never', { timeoutMs: 1 })
      },
    })
    await queue.dispatch(job, { id: 3 })
    // Run 1 parks with a 1 ms deadline and spends no attempt. Run 2, past the deadline with no signal, throws FCT_E145:
    // attempt 1 fails and is retried (retries: 1). Run 3 is attempt 2, also timed out, so it is the final failure.
    // A parked run is not processed, so each run is bounded by `once`.
    // Each run waits past the previous deadline before the next, so every run sees the timeout it is meant to see.
    for (let run = 1; run <= 3; run++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      await queue.work({ once: true, pollMs: 5 })
    }
    // The stable outcome: two attempts were spent on the timed-out wait, and the second was the final failure.
    const failed = await manager.query<{ n: number }>('select count(*) as n from factoria_failed_jobs')
    assert.equal(failed.rows[0]?.n, 1, 'after the second FCT_E145 the job is in the failed store')
  })

  it('a signal for an unknown job returns false and stores nothing', async () => {
    const manager = await migrated('unknown.sqlite')
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    assert.equal(await queue.signal?.(999, 'nothing'), false)
    const stored = (await manager.query<{ n: number }>('select count(*) as n from factoria_job_signals')).rows[0]
    assert.equal(stored?.n, 0)
  })

  it('signal rows are removed when the job completes', async () => {
    const manager = await migrated('cleanup.sqlite')
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const job = defineJob<{ id: number }>({
      name: 'sig.cleanup',
      handler: async (_payload, ctx) => {
        await ctx.waitForSignal?.('go')
      },
    })
    await queue.dispatch(job, { id: 4 })
    await queue.work({ once: true, pollMs: 5 })
    const row = (await manager.query<{ id: number }>('select id from factoria_jobs')).rows[0]
    assert.ok(row)
    await queue.signal?.(row.id, 'go', null)
    await queue.work({ maxJobs: 1, pollMs: 5 })
    const left = (await manager.query<{ n: number }>('select count(*) as n from factoria_job_signals')).rows[0]
    assert.equal(left?.n, 0)
  })
})
