import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { tracingChannels } from '@factoria-js/core'
import { createQueueFeatureTables, createQueueTables, databaseQueueDriver, queueFeaturesMigration, queueMigration } from '../src/index.ts'
import type { ReservedJob } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-queue-features-'))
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

/** Records every SQL statement the database runs while `work` executes. */
async function captureSql(work: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = []
  const subscriber = { start(ctx: { sql: string }) { seen.push(ctx.sql) }, end() {}, asyncStart() {}, asyncEnd() {}, error() {} }
  tracingChannels.dbQuery.subscribe(subscriber as never)
  try {
    await work()
  } finally {
    tracingChannels.dbQuery.unsubscribe(subscriber as never)
  }
  return seen
}

const reserveAll = async (driver: ReturnType<typeof databaseQueueDriver>, queue = 'default') => {
  const jobs: ReservedJob[] = []
  for (let job = await driver.reserve(queue, 'w', Date.now()); job !== null; job = await driver.reserve(queue, 'w', Date.now())) jobs.push(job)
  return jobs
}

describe('features off', () => {
  it('keeps the flag-off SQL: reserve orders by id and no feature column appears', async () => {
    const manager = openFile('off.sqlite')
    await createQueueTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    await driver.push({ name: 'a', queue: 'default', payload: { n: 1 }, availableAt: 0 })
    const sql = await captureSql(() => driver.reserve('default', 'w', Date.now()))
    const reserve = sql.find((statement) => statement.includes('for update') || statement.includes('returning'))
    assert.ok(reserve?.includes('order by "id"'), `reserve must order by id, got: ${reserve}`)
    const all = await captureSql(async () => {
      await driver.push({ name: 'b', queue: 'default', payload: {}, availableAt: 0 })
      await driver.reserve('default', 'w', Date.now())
    })
    assert.equal(all.some((statement) => /priority|unique_key|trace|factoria_job_history/.test(statement)), false)
  })
})

describe('features on [sqlite]', () => {
  it('runs jobs by priority, then availability, then id', async () => {
    const manager = openFile('priority.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    await driver.push({ name: 'low', queue: 'default', payload: 1, availableAt: 0, priority: 5 })
    await driver.push({ name: 'high', queue: 'default', payload: 2, availableAt: 0, priority: 0 })
    const order = (await reserveAll(driver)).map((job) => job.name)
    assert.deepEqual(order, ['high', 'low'])
  })

  it('drops a duplicate while a job with the same unique key is pending', async () => {
    const manager = openFile('unique.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const first = await driver.push({ name: 'u', queue: 'default', payload: 1, availableAt: 0, unique: { key: 'k1' } })
    const second = await driver.push({ name: 'u', queue: 'default', payload: 2, availableAt: 0, unique: { key: 'k1' } })
    assert.equal(first?.dispatched, true)
    assert.deepEqual(second, { dispatched: false, reason: 'duplicate' })
  })

  it('two concurrent dispatches with one unique key leave exactly one row', async () => {
    const manager = openFile('race.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const input = { name: 'race', queue: 'default', payload: 1, availableAt: 0, unique: { key: 'same' } }
    const results = await Promise.all([driver.push(input), driver.push(input)])
    assert.equal(results.filter((result) => result?.dispatched === true).length, 1)
    assert.equal((await reserveAll(driver)).length, 1)
  })

  it('unique.forMs without keepCompleted is refused with FCT_E144', async () => {
    const manager = openFile('forms-no-keep.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    await assert.rejects(driver.push({ name: 'w', queue: 'default', payload: 1, availableAt: 0, unique: { key: 'k', forMs: 1000 } }), (error: unknown) => (error as { code?: string }).code === 'FCT_E144')
  })

  it('unique.forMs with keepCompleted drops a repeat until the window passes', async () => {
    const manager = openFile('forms.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, keepCompleted: true, visibilityMs: 60_000 })
    await driver.push({ name: 'w', queue: 'default', payload: 1, availableAt: 0, unique: { key: 'once', forMs: 60_000 } })
    const [job] = await reserveAll(driver)
    assert.ok(job !== undefined)
    await driver.complete(job)
    const repeat = await driver.push({ name: 'w', queue: 'default', payload: 2, availableAt: 0, unique: { key: 'once', forMs: 60_000 } })
    assert.deepEqual(repeat, { dispatched: false, reason: 'duplicate' })
  })

  it('debounce replaces the pending payload and pushes availability later', async () => {
    const manager = openFile('debounce.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const first = await driver.push({ name: 'd', queue: 'default', payload: { v: 1 }, availableAt: 0, debounce: { key: 'dk', ms: 1000 } })
    const second = await driver.push({ name: 'd', queue: 'default', payload: { v: 2 }, availableAt: 0, debounce: { key: 'dk', ms: 1000 } })
    assert.equal(first?.dispatched, true)
    assert.deepEqual(second, { dispatched: true, reason: 'debounced' })
    const rows = await manager.query<{ payload: string; available_at: number }>('select payload, available_at from factoria_jobs')
    assert.equal(rows.rows.length, 1)
    assert.equal(rows.rows[0]?.payload, JSON.stringify({ v: 2 }))
    assert.ok((rows.rows[0]?.available_at ?? 0) > Date.now())
  })

  it('records completed and final failed jobs in history, filtered and pruned', async () => {
    const manager = openFile('history.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, keepCompleted: true, keepFailed: true, pruneMs: 1, visibilityMs: 60_000 })
    await driver.push({ name: 'ok', queue: 'default', payload: 1, availableAt: 0 })
    await driver.push({ name: 'bad', queue: 'default', payload: 2, availableAt: 0 })
    const [ok, bad] = await reserveAll(driver)
    assert.ok(ok !== undefined && bad !== undefined)
    await driver.complete(ok)
    await driver.fail(bad, new Error('boom'))
    const completed = await driver.history?.({ status: 'completed' })
    assert.equal(completed?.length, 1)
    assert.equal(completed?.[0]?.name, 'ok')
    const failed = await driver.history?.({ status: 'failed' })
    assert.equal(failed?.[0]?.error?.includes('boom'), true)
    assert.equal(failed?.[0]?.payload, 2)
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(await driver.pruneHistory?.(undefined, Date.now()), 2)
  })

  it('the feature migration adds the columns and history table once, and rolls back the history table', async () => {
    const manager = openFile('migration.sqlite')
    const migrator = createMigrator({ database: manager, migrations: { '0001_queue': queueMigration(), '0002_features': queueFeaturesMigration() } })
    await migrator.migrate()
    assert.equal(await manager.schema.hasTable('factoria_job_history'), true)
    await migrator.rollback()
    assert.equal(await manager.schema.hasTable('factoria_job_history'), false)
  })
})
