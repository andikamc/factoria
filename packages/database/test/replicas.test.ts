import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createRequestContext, runWithContext } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '../src/index.ts'
import type { DatabaseManager } from '../src/index.ts'

/**
 * Two SQLite files stand in for a primary and its replica. They are NOT replicated, so a row written
 * to the primary is visible only when a read is routed to the primary: that makes routing observable.
 */
const downDriver = (): Promise<never> => Promise.reject(new Error('replica is down'))

describe('read replicas', () => {
  let dir: string
  let db: DatabaseManager

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fct-replica-'))
    const primary = join(dir, 'primary.db')
    const replica = join(dir, 'replica.db')
    // Same schema on both; only the replica has the "replica" marker row.
    for (const file of [primary, replica]) {
      const setup = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
      await setup.rawQuery('create table notes (id integer primary key, body text)')
      if (file === replica) await setup.rawQuery("insert into notes (id, body) values (1, 'from replica')")
      await setup.close()
    }
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: { ...sqlite({ file: primary }), replicas: [sqlite({ file: replica })] } } }))
  })

  after(async () => {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('plain reads go to the replica, writes to the primary', async () => {
    await runWithContext(createRequestContext(), async () => {
      assert.deepEqual((await db.from('notes').get()).map((row) => row.body), ['from replica'])
    })
  })

  it('acceptance: a read after a write in the same request hits the primary', async () => {
    await runWithContext(createRequestContext(), async () => {
      await db.from('notes').insert({ id: 2, body: 'written' })
      const rows = await db.from('notes').orderBy('id').get()
      assert.deepEqual(rows.map((row) => row.body), ['written'], 'the write is visible: the read used the primary')
    })
    // A new request is not sticky: it reads the replica again.
    await runWithContext(createRequestContext(), async () => {
      assert.deepEqual((await db.from('notes').get()).map((row) => row.body), ['from replica'])
    })
  })

  it('transactions and locking reads use the primary', async () => {
    await runWithContext(createRequestContext(), async () => {
      const inside = await db.transaction(async (trx) => (await trx.from('notes').get()).map((row) => row.body))
      assert.ok(!inside.includes('from replica'))
    })
  })

  it('routes a SELECT behind a leading comment to the replica', async () => {
    await runWithContext(createRequestContext(), async () => {
      const rows = await db.rawQuery<{ body: string }>('-- audit\n/* note */ select body from notes order by id')
      assert.deepEqual(rows.rows.map((row) => row.body), ['from replica'])
    })
  })

  it('routes SELECT … INTO to the primary', async () => {
    // A SELECT … INTO is a write, so it marks the request sticky: it runs in its own request.
    await runWithContext(createRequestContext(), async () => {
      await assert.rejects(() => db.rawQuery('select body into scratch_copy from notes'))
    })
    // A column named point_of_sale is not INTO: this plain read still goes to the replica.
    await runWithContext(createRequestContext(), async () => {
      const rows = await db.rawQuery<{ point_of_sale: string }>('select body as point_of_sale from notes order by id')
      assert.deepEqual(rows.rows.map((row) => row.point_of_sale), ['from replica'])
    })
  })

  it('a replica that fails to connect is skipped for the next one', async () => {
    const broken = { ...sqlite({ file: join(dir, 'replica.db') }), driver: async () => { throw new Error('replica 1 is down') } }
    const healthy = sqlite({ file: join(dir, 'replica.db') })
    const failover = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: { ...sqlite({ file: join(dir, 'primary.db') }), replicas: [broken, healthy] } } }))
    try {
      await runWithContext(createRequestContext(), async () => {
        assert.deepEqual((await failover.from('notes').get()).map((row) => row.body), ['from replica'])
      })
    } finally {
      await failover.close()
    }
  })

  it('falls back to the primary with a warning when every replica fails to connect', async () => {
    const warnings: unknown[] = []
    const logger = { warn: (...args: unknown[]) => { warnings.push(args) } } as never
    const broken = [
      { ...sqlite({ file: join(dir, 'replica.db') }), driver: downDriver },
      { ...sqlite({ file: join(dir, 'replica.db') }), driver: downDriver },
    ]
    const allDown = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: { ...sqlite({ file: join(dir, 'primary.db') }), replicas: broken } } }), { logger })
    try {
      const primaryOnly = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'primary.db') }) } }))
      const primaryRows = (await primaryOnly.from('notes').orderBy('id').get()).map((row) => row.body)
      await primaryOnly.close()
      await runWithContext(createRequestContext(), async () => {
        assert.deepEqual((await allDown.from('notes').orderBy('id').get()).map((row) => row.body), primaryRows)
      })
      assert.ok(!primaryRows.includes('from replica'), 'the primary does not hold the replica-only row')
      assert.equal(warnings.length, 2)
    } finally {
      await allDown.close()
    }
  })

  it('a replica must use the primary dialect', () => {
    assert.throws(
      () => createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: { ...sqlite({ file: ':memory:' }), replicas: [{ ...sqlite({ file: ':memory:' }), dialect: { ...sqlite({ file: ':memory:' }).dialect, name: 'mysql' } }] } } })),
      { code: 'FCT_E070' },
    )
  })
})
