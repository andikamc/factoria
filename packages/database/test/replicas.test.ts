import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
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

  it('a replica must use the primary dialect', () => {
    assert.throws(
      () => createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: { ...sqlite({ file: ':memory:' }), replicas: [{ ...sqlite({ file: ':memory:' }), dialect: { ...sqlite({ file: ':memory:' }).dialect, name: 'mysql' } }] } } })),
      { code: 'FCT_E070' },
    )
  })
})
