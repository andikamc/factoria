import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { cache, createCacheManager, databaseStore, defineCacheConfig, memoryStore } from '@factoria-js/cache'
import type { CacheManager } from '@factoria-js/cache'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'
import { createSchedule, scheduler } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-scheduler-'))
const managers: DatabaseManager[] = []
const caches: CacheManager[] = []
after(async () => {
  for (const manager of managers) await manager.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A cache manager backed by the shared SQLite file: what two servers sharing one database would use. */
function sharedCache(file: string): CacheManager {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
  managers.push(db)
  const manager = createCacheManager(defineCacheConfig({ default: 'db', stores: { db: databaseStore({ database: () => db }) } }))
  caches.push(manager)
  return manager
}

const at = (iso: string): Temporal.Instant => Temporal.Instant.from(iso)

describe('schedule', () => {
  it('runs only tasks due in the given minute, in their own zone', async () => {
    const schedule = createSchedule()
    const ran: string[] = []
    schedule.call('every', () => { ran.push('every') }).everyMinute()
    schedule.call('hourly', () => { ran.push('hourly') }).hourly()
    schedule.call('jakarta-2am', () => { ran.push('jakarta-2am') }).dailyAt('02:00').timezone('Asia/Jakarta')
    schedule.call('five', () => { ran.push('five') }).cron('*/5 * * * *')

    await schedule.runDue(at('2026-11-04T19:00:00Z'))
    assert.deepEqual(ran.toSorted(), ['every', 'five', 'hourly', 'jakarta-2am'])
    ran.length = 0
    await schedule.runDue(at('2026-11-04T19:03:00Z'))
    assert.deepEqual(ran, ['every'])
  })

  it('reports failures without stopping other tasks, and pings around a task', async () => {
    const pings: string[] = []
    const schedule = createSchedule({ fetch: (url) => { pings.push(url); return Promise.resolve() } })
    const order: string[] = []
    schedule.call('bad', () => { order.push('bad'); throw new Error('boom') }).everyMinute().pingBefore('https://ping/start').thenPing('https://ping/done')
    schedule.call('good', () => { order.push('good') }).everyMinute().pingBefore('https://ok/start').thenPing('https://ok/done')
    const results = await schedule.runDue(at('2026-11-04T10:00:00Z'))
    assert.deepEqual(results.map((entry) => [entry.name, entry.status]), [['bad', 'failed'], ['good', 'ran']])
    assert.equal(results[0]?.error?.message, 'boom')
    assert.ok(pings.includes('https://ping/start'))
    assert.ok(!pings.includes('https://ping/done'), 'thenPing only follows success')
    assert.ok(pings.includes('https://ok/done'))
  })

  it('a failing ping never fails the task', async () => {
    const schedule = createSchedule({ fetch: () => Promise.reject(new Error('network down')) })
    schedule.call('t', () => {}).everyMinute().pingBefore('https://x').thenPing('https://y')
    assert.equal((await schedule.runDue(at('2026-11-04T10:00:00Z')))[0]?.status, 'ran')
  })

  it('validates tasks', () => {
    const schedule = createSchedule()
    schedule.call('no-frequency', () => {})
    assert.throws(() => schedule.tasks(), /no frequency/)
    assert.throws(() => schedule.call('no-frequency', () => {}), /already exists/)
    assert.throws(() => schedule.call('z', () => {}).timezone('Mars/Olympus'), RangeError)
    assert.throws(() => schedule.call('d', () => {}).dailyAt('25:00'), SyntaxError)
  })

  it('nextRun uses the task zone', () => {
    const schedule = createSchedule()
    schedule.call('report', () => {}).dailyAt('02:00').timezone('Asia/Jakarta')
    assert.equal(schedule.nextRun('report', at('2026-11-04T12:00:00Z')).toInstant().toString(), '2026-11-04T19:00:00Z')
  })

  it('withoutOverlapping skips while the previous run holds the lock, and releases it afterwards', async () => {
    const locks = createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))
    const schedule = createSchedule({ locks: () => locks })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let runs = 0
    schedule.call('slow', async () => { runs++; await gate }).everyMinute().withoutOverlapping()

    const first = schedule.runDue(at('2026-11-04T10:00:00Z'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = await schedule.runDue(at('2026-11-04T10:01:00Z'))
    assert.equal(second[0]?.status, 'skipped-overlap')
    await assert.rejects(schedule.runNow('slow'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E102')
    release()
    assert.equal((await first)[0]?.status, 'ran')

    const third = await schedule.runDue(at('2026-11-04T10:02:00Z'))
    assert.equal(third[0]?.status, 'ran')
    assert.equal(runs, 2)
  })

  it('onOneServer: two instances sharing one database cache never run the same task at once', async () => {
    const file = join(dir, 'shared.sqlite')
    const make = (name: string, log: string[]): ReturnType<typeof createSchedule> => {
      const shared = sharedCache(file)
      const schedule = createSchedule({ locks: () => shared })
      schedule.call('billing', async () => {
        log.push(`${name}:start`)
        await new Promise((resolve) => setTimeout(resolve, 40))
        log.push(`${name}:end`)
      }).everyMinute().onOneServer()
      return schedule
    }
    const log: string[] = []
    const a = make('a', log)
    const b = make('b', log)
    const minute = at('2026-11-04T10:00:00Z')

    const [ra, rb] = await Promise.all([a.runDue(minute), b.runDue(minute)])
    const statuses = [ra[0]?.status, rb[0]?.status].toSorted()
    assert.deepEqual(statuses, ['ran', 'skipped-server'])
    assert.equal(log.filter((entry) => entry.endsWith(':start')).length, 1)

    // The next minute is a new claim: it runs again, on exactly one of them.
    const next = at('2026-11-04T10:01:00Z')
    const again = (await Promise.all([a.runDue(next), b.runDue(next)])).flat().map((entry) => entry.status).toSorted()
    assert.deepEqual(again, ['ran', 'skipped-server'])
  })

  it('locks without a cache fail with a clear FCT_E102 message', async () => {
    const schedule = createSchedule()
    schedule.call('x', () => {}).everyMinute().onOneServer()
    await assert.rejects(schedule.runDue(at('2026-11-04T10:00:00Z')), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E102' && /cache/.test(error.message))
  })
})

describe('scheduler plugin', () => {
  it('binds schedule over the cache binding and defines tasks once', async () => {
    let defined = 0
    await using test = await createTestApp({
      plugins: [
        cache(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } })),
        scheduler({ define: (schedule) => { defined++; schedule.call('tick', () => {}).everyMinute().onOneServer() } }),
      ],
    })
    const schedule = test.app.container.make('schedule')
    assert.equal(test.app.container.make('schedule'), schedule)
    assert.equal(defined, 1)
    const first = await schedule.runDue(at('2026-11-04T10:00:00Z'))
    assert.equal(first[0]?.status, 'ran')
    const again = await schedule.runDue(at('2026-11-04T10:00:30Z'))
    assert.equal(again[0]?.status, 'skipped-server', 'the same minute is claimed once')
  })
})
