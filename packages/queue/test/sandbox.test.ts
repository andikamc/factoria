import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, databaseQueueDriver, defineJob, queueFeaturesMigration, queueFlowsMigration, queueLimitsMigration, queueMigration } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-queue-sandbox-'))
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

const fixture = (file: string): string => new URL(`./fixtures/${file}`, import.meta.url).pathname

describe('defineJob sandbox validation', () => {
  it('refuses a job with both a handler and a sandbox, and one with neither', () => {
    assert.throws(() => defineJob({ name: 'both', handler: () => {}, sandbox: { module: fixture('sandbox-ok.mjs') } }), RangeError)
    assert.throws(() => defineJob({ name: 'neither' }), RangeError)
  })

  it('accepts a sandbox job with no handler', () => {
    const job = defineJob({ name: 'sandboxed', sandbox: { module: fixture('sandbox-ok.mjs') } })
    assert.equal(job.name, 'sandboxed')
    assert.equal(typeof job.handler, 'function')
  })
})

describe('sandbox worker [sqlite]', () => {
  it('runs the fixture export in a worker: the payload goes in, the side effect comes out', async () => {
    const manager = openFile('sandbox-ok.sqlite')
    await createMigrator({ database: manager, migrations: { '0001_queue': queueMigration(), '0002_features': queueFeaturesMigration(), '0003_limits': queueLimitsMigration(), '0004_flows': queueFlowsMigration() } }).migrate()
    const queue = createQueue({ driver: databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 }) })
    const out = join(dir, 'sandbox-ok.json')
    const job = defineJob<{ n: number; out: string }>({ name: 'sb.ok', sandbox: { module: fixture('sandbox-ok.mjs') } })
    await queue.dispatch(job, { n: 7, out })
    const result = await queue.work({ maxJobs: 1, pollMs: 5 })
    assert.equal(result.processed, 1)
    assert.equal(result.failed, 0)
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { n: 7, attempt: 1, queue: 'default' })
  })

  it('an error inside the sandbox fails the job with its message', async () => {
    const manager = openFile('sandbox-fail.sqlite')
    await createMigrator({ database: manager, migrations: { '0001_queue': queueMigration(), '0002_features': queueFeaturesMigration(), '0003_limits': queueLimitsMigration(), '0004_flows': queueFlowsMigration() } }).migrate()
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const job = defineJob<{ n: number }>({ name: 'sb.fail', retries: 0, sandbox: { module: fixture('sandbox-fail.mjs') } })
    await queue.dispatch(job, { n: 1 })
    const result = await queue.work({ maxJobs: 1, pollMs: 5 })
    assert.equal(result.failed, 1)
    const failed = await driver.failed()
    assert.match(failed[0]?.exception ?? '', /sandbox broke on purpose/)
  })

  it('a timeout terminates the worker and fails the attempt', async () => {
    const manager = openFile('sandbox-hang.sqlite')
    await createMigrator({ database: manager, migrations: { '0001_queue': queueMigration(), '0002_features': queueFeaturesMigration(), '0003_limits': queueLimitsMigration(), '0004_flows': queueFlowsMigration() } }).migrate()
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const job = defineJob<{ n: number }>({ name: 'sb.hang', retries: 0, sandbox: { module: fixture('sandbox-hang.mjs'), timeoutMs: 50 } })
    await queue.dispatch(job, { n: 1 })
    const started = Date.now()
    const result = await queue.work({ maxJobs: 1, pollMs: 5 })
    assert.equal(result.failed, 1)
    assert.ok(Date.now() - started < 5000, 'the timeout must end the attempt, not wait for the worker to finish')
    const failed = await driver.failed()
    assert.match(failed[0]?.exception ?? '', /timed out after 50 ms/)
  })
})
