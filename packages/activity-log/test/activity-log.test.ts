import assert from 'node:assert/strict'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createRequestContext, runWithContext, setActor } from '@factoria-js/core'
import { createDatabaseManager, createMigrator, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'
import { activityLog, activityLogMigration, activityLogOutcomeMigration, createActivityLog } from '../src/index.ts'
import type { ActivityLog } from '../src/index.ts'

const invoice = { type: 'invoice', id: 12 }

async function withDatabase(run: (manager: DatabaseManager) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-activity-'))
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'a.sqlite') }) } }))
  try {
    await createMigrator({ database: manager, migrations: { '0001_activity': activityLogMigration() } }).migrate()
    await run(manager)
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function withLog(run: (log: ActivityLog, manager: DatabaseManager) => Promise<void>, options = {}): Promise<void> {
  await withDatabase((manager) => run(createActivityLog(() => manager, options), manager))
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => (error as { code?: string }).code === code)
}

describe('migration', () => {
  it('creates the table with the three indexes, and down drops it', async () => {
    await withDatabase(async (manager) => {
      assert.equal(await manager.schema.hasTable('activity_log'), true)
      const indexes = await manager.rawQuery("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity_log'")
      const names = indexes.rows.map((row) => String(row.name))
      for (const name of ['activity_log_subject', 'activity_log_causer', 'activity_log_log_name']) assert.ok(names.includes(name), name)
      await createMigrator({ database: manager, migrations: { '0001_activity': activityLogMigration() } }).rollback()
      assert.equal(await manager.schema.hasTable('activity_log'), false)
    })
  })
})

describe('builder', () => {
  it('stores an entry with log, subject, causer, properties and event', async () => {
    await withLog(async (activity, manager) => {
      const entry = await activity.in('billing').on(invoice).by({ id: 1, type: 'user' }).with({ amount: 5 }).event('approved').log('Invoice approved')
      assert.ok(entry !== undefined)
      assert.equal(entry.logName, 'billing')
      assert.deepEqual(entry.subject, { type: 'invoice', id: '12' })
      assert.deepEqual(entry.causer, { type: 'user', id: '1' })
      assert.deepEqual(entry.properties, { amount: 5 })
      assert.equal(entry.event, 'approved')
      const row = await manager.from('activity_log').first()
      assert.equal(row?.description, 'Invoice approved')
      assert.equal(row?.properties, '{"amount":5}')
      const [read] = await activity.inLog('billing')
      assert.deepEqual(read, entry)
    })
  })

  it('is immutable: deriving a builder never changes the one it came from', async () => {
    await withLog(async (activity) => {
      const base = activity.in('a').with({ x: 1 })
      const derived = base.in('b').with({ y: 2 })
      const first = await base.log('one')
      const second = await derived.log('two')
      assert.equal(first?.logName, 'a')
      assert.deepEqual(first?.properties, { x: 1 })
      assert.equal(second?.logName, 'b')
      assert.deepEqual(second?.properties, { x: 1, y: 2 })
      assert.equal((await activity.log('plain'))?.logName, 'default')
    })
  })

  it('rejects bad input with FCT_E042 and writes nothing', async () => {
    await withLog(async (activity, manager) => {
      await rejectsWith(activity.log(''), 'FCT_E042')
      assert.throws(() => activity.on({ type: 'bad type!', id: 1 }), { code: 'FCT_E042' })
      assert.throws(() => activity.on({ type: 'invoice', id: '' }), { code: 'FCT_E042' })
      assert.throws(() => activity.in(''), { code: 'FCT_E042' })
      assert.equal(await manager.from('activity_log').count(), 0)
    })
  })

  it('redacts sensitive property keys, including nested ones and listed paths', async () => {
    await withLog(
      async (activity) => {
        const entry = await activity.with({ password: 'hunter2', nested: { apiToken: 'abc', ok: 1 }, card: '4111' }).log('x')
        assert.deepEqual(entry?.properties, { password: '[REDACTED]', nested: { apiToken: '[REDACTED]', ok: 1 }, card: '[REDACTED]' })
        const [stored] = await activity.inLog('default')
        assert.equal(stored?.properties.password, '[REDACTED]')
      },
      { redact: ['card'] },
    )
  })

  it('writes nothing and resolves undefined when disabled', async () => {
    await withLog(
      async (activity, manager) => {
        assert.equal(await activity.on(invoice).log('ignored'), undefined)
        assert.equal(await manager.from('activity_log').count(), 0)
      },
      { enabled: false },
    )
  })

  it('uses the logName default', async () => {
    await withLog(async (activity) => assert.equal((await activity.log('x'))?.logName, 'sales'), { logName: 'sales' })
  })

  it('rejects bad options with FCT_E024', () => {
    assert.throws(() => createActivityLog(() => undefined as never, { logName: '' }), { code: 'FCT_E024' })
    assert.throws(() => activityLog({ table: 'no spaces' }), { code: 'FCT_E024' })
  })
})

describe('causer from the request context', () => {
  it('takes the actor of the current request when by() is not called', async () => {
    await withLog(async (activity) => {
      const ctx = createRequestContext({ actor: { id: 7 } })
      const entry = await runWithContext(ctx, () => activity.log('from context'))
      assert.deepEqual(entry?.causer, { type: 'user', id: '7' })
      const typed = await runWithContext(createRequestContext({ actor: { id: 'svc', type: 'system' } }), () => activity.log('typed'))
      assert.deepEqual(typed?.causer, { type: 'system', id: 'svc' })
    })
  })

  it('lets by() win, and by(null) means nobody', async () => {
    await withLog(async (activity) => {
      await runWithContext(createRequestContext({}), async () => {
        setActor({ id: 7 })
        assert.equal((await activity.by({ id: 9 }).log('explicit'))?.causer?.id, '9')
        assert.equal((await activity.by(null).log('nobody'))?.causer, null)
        assert.equal((await activity.log('context'))?.causer?.id, '7')
      })
      assert.equal((await activity.log('no context'))?.causer, null)
    })
  })
})

describe('batches', () => {
  it('gives every entry in a batch the same UUID and others none', async () => {
    await withLog(async (activity) => {
      const result = await activity.batch(async (log) => {
        await log.on(invoice).log('a')
        await log.in('x').log('b')
        return 'done'
      })
      assert.equal(result, 'done')
      await activity.batch((log) => log.log('c'))
      await activity.log('outside')
      const entries = await activity.inLog('default')
      const [outside, c, a] = entries
      assert.equal(outside?.batchId, null)
      assert.match(c?.batchId ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-/)
      assert.notEqual(c?.batchId, a?.batchId)
      const inFirst = [...entries, ...(await activity.inLog('x'))].filter((entry) => entry.batchId === a?.batchId)
      assert.equal(inFirst.length, 2)
    })
  })
})

describe('queries', () => {
  it('returns newest first and pages with limit and before', async () => {
    await withLog(async (activity) => {
      for (let n = 1; n <= 5; n += 1) await activity.on(invoice).by({ id: 1 }).log(`entry ${n}`)
      await activity.on({ type: 'invoice', id: 99 }).by({ id: 2 }).log('other')
      const first = await activity.forSubject(invoice, { limit: 2 })
      assert.deepEqual(first.map((entry) => entry.description), ['entry 5', 'entry 4'])
      const second = await activity.forSubject(invoice, { limit: 2, before: first.at(-1)?.id })
      assert.deepEqual(second.map((entry) => entry.description), ['entry 3', 'entry 2'])
      const last = await activity.forSubject(invoice, { before: second.at(-1)?.id })
      assert.deepEqual(last.map((entry) => entry.description), ['entry 1'])
      assert.equal((await activity.causedBy({ id: 2 })).length, 1)
      assert.equal((await activity.causedBy({ id: 1, type: 'user' })).length, 5)
      assert.equal((await activity.causedBy({ id: 1, type: 'client' })).length, 0)
    })
  })

  it('rejects a bad limit or cursor with FCT_E042', async () => {
    await withLog(async (activity) => {
      await rejectsWith(activity.inLog('default', { limit: 0 }), 'FCT_E042')
      await rejectsWith(activity.inLog('default', { limit: 5000 }), 'FCT_E042')
      await rejectsWith(activity.inLog('default', { before: -1 }), 'FCT_E042')
    })
  })
})

describe('prune', () => {
  it('deletes only entries older than the cutoff', async () => {
    await withLog(async (activity, manager) => {
      await activity.log('old')
      await activity.log('new')
      const old = Temporal.Now.instant().subtract({ hours: 24 * 40 })
      await manager.from('activity_log').where('description', 'old').update({ created_at: old })
      assert.equal(await activity.prune({ olderThanDays: 30 }), 1)
      assert.deepEqual((await activity.inLog('default')).map((entry) => entry.description), ['new'])
      assert.equal(await activity.prune({ olderThanDays: 30 }), 0)
      await rejectsWith(activity.prune({ olderThanDays: -1 }), 'FCT_E042')
    })
  })
})

describe('plugin', () => {
  it('binds activityLog over the db binding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-activity-app-'))
    const test = await createTestApp({
      plugins: [database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'a.sqlite') }) } })), activityLog({ logName: 'app' })],
    })
    try {
      await createMigrator({ database: test.app.container.make('db') as DatabaseManager, migrations: { '0001_activity': activityLogMigration() } }).migrate()
      const entry = await test.app.container.make('activityLog').on(invoice).log('hello')
      assert.equal(entry?.logName, 'app')
    } finally {
      await test.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

async function withOutcomeDatabase(run: (log: ActivityLog, manager: DatabaseManager) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-activity-outcome-'))
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'a.sqlite') }) } }))
  try {
    await createMigrator({
      database: manager,
      migrations: { '0001_activity': activityLogMigration(), '0002_outcome': activityLogOutcomeMigration() },
    }).migrate()
    await run(createActivityLog(() => manager), manager)
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
}

describe('outcome, request metadata and query filters', () => {

  it('writes without the new migration still succeed when .outcome() and .request() are used', async () => {
    await withLog(async (activity) => {
      const entry = await activity
        .on(invoice)
        .outcome('failure', new TypeError('bad'))
        .request({ clientIp: '203.0.113.5', requestId: 'req-1', headers: new Headers({ 'user-agent': 'Mozilla/5.0' }) })
        .log('failed without migration')
      assert.ok(entry !== undefined)
      assert.equal(entry.outcome, undefined)
      assert.equal(entry.ip, undefined)
      const [read] = await activity.forSubject(invoice)
      assert.deepEqual(read, entry)
      assert.deepEqual(await activity.query({ outcome: 'failure' }), [])
    })
  })

  it('activityLogOutcomeMigration migrates up and rolls back cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-activity-rb-'))
    const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'a.sqlite') }) } }))
    try {
      await createMigrator({ database: manager, migrations: { '0001_activity': activityLogMigration() } }).migrate()
      const migrator = createMigrator({
        database: manager,
        migrations: { '0001_activity': activityLogMigration(), '0002_outcome': activityLogOutcomeMigration() },
      })
      await migrator.migrate()
      const colsUp = (await manager.schema.columns('activity_log')).map((col) => col.name)
      for (const name of ['outcome', 'error_name', 'error_message', 'ip', 'user_agent', 'request_id']) {
        assert.ok(colsUp.includes(name), name)
      }
      await migrator.rollback()
      const colsDown = (await manager.schema.columns('activity_log')).map((col) => col.name)
      for (const name of ['outcome', 'error_name', 'error_message', 'ip', 'user_agent', 'request_id']) {
        assert.equal(colsDown.includes(name), false, name)
      }
    } finally {
      await manager.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('stores outcome and error (name/message only), and truncates user agent to 255 chars', async () => {
    await withOutcomeDatabase(async (activity, manager) => {
      const err = new RangeError('Amount must be positive')
      err.stack = 'SECRET_STACK_LINE'
      const longUa = 'U'.repeat(300)
      const failed = await activity
        .in('billing')
        .on(invoice)
        .outcome('failure', err)
        .request({
          clientIp: '198.51.100.10',
          requestId: 'req-abc',
          headers: new Headers({ 'user-agent': longUa }),
        })
        .log('Charge failed')

      assert.ok(failed !== undefined)
      assert.equal(failed.outcome, 'failure')
      assert.deepEqual(failed.error, { name: 'RangeError', message: 'Amount must be positive' })
      assert.equal(failed.ip, '198.51.100.10')
      assert.equal(failed.userAgent?.length, 255)
      assert.equal(failed.userAgent, 'U'.repeat(255))
      assert.equal(failed.requestId, 'req-abc')

      const row = await manager.from('activity_log').where('id', failed.id).first()
      assert.equal(row?.error_name, 'RangeError')
      assert.equal(row?.error_message, 'Amount must be positive')
      assert.equal(String(row?.error_message).includes('SECRET_STACK_LINE'), false)

      // Immutability: deriving .outcome('success') clears error; .request({}) clears request fields.
      const base = activity.outcome('failure', err).request({ clientIp: '1.2.3.4', requestId: 'r1' })
      const ok = await base.outcome('success').request({}).log('Recovered')
      assert.equal(ok?.outcome, 'success')
      assert.equal(ok?.error, null)
      assert.equal(ok?.ip, null)
      assert.equal(ok?.userAgent, null)
      assert.equal(ok?.requestId, null)

      const [read] = await activity.query({ outcome: 'failure' })
      assert.deepEqual(read, failed)
    })
  })

  it('query() filters by logName, subject, causer, event, outcome and pages with limit and before', async () => {
    await withOutcomeDatabase(async (activity) => {
      const a1 = await activity.in('billing').on({ type: 'invoice', id: 1 }).by({ id: 10 }).event('pay').outcome('success').log('pay 1')
      const a2 = await activity.in('billing').on({ type: 'invoice', id: 2 }).by({ id: 10 }).event('pay').outcome('failure', new Error('declined')).log('pay 2')
      const a3 = await activity.in('billing').on({ type: 'invoice', id: 1 }).by({ id: 10 }).event('pay').outcome('failure', new Error('timeout')).log('pay 3')
      await activity.in('auth').on({ type: 'user', id: 10 }).by({ id: 10 }).event('login').outcome('failure', new Error('bad pw')).log('login fail')

      // Filter by logName + subject type + outcome with cursor pagination
      const page1 = await activity.query({ logName: 'billing', subject: { type: 'invoice' }, outcome: 'failure', limit: 1 })
      assert.deepEqual(page1.map((entry) => entry.id), [a3?.id])
      const page2 = await activity.query({ logName: 'billing', subject: { type: 'invoice' }, outcome: 'failure', limit: 1, before: page1[0]?.id })
      assert.deepEqual(page2.map((entry) => entry.id), [a2?.id])

      // Filter by exact subject + outcome
      const inv1Success = await activity.query({ subject: { type: 'invoice', id: 1 }, outcome: 'success' })
      assert.deepEqual(inv1Success.map((entry) => entry.id), [a1?.id])

      // Existing helpers also accept the extended filters
      const billingFailures = await activity.inLog('billing', { outcome: 'failure' })
      assert.deepEqual(billingFailures.map((entry) => entry.id), [a3?.id, a2?.id])

      // Invalid outcome throws FCT_E042
      assert.throws(() => activity.outcome('unknown' as never), { code: 'FCT_E042' })
      await rejectsWith(activity.query({ outcome: 'unknown' as never }), 'FCT_E042')
    })
  })
})
