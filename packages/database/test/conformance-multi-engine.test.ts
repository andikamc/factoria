import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig } from '../src/index.ts'
import type { DatabaseManager } from '../src/contracts.ts'
import { mysql, postgres, sqlite } from '../src/drivers/index.ts'
import { dockerAvailable, startEngine } from '../src/conformance/engines.ts'
import type { RunningEngine } from '../src/conformance/engines.ts'

// one app reads from several engines through one manager.
if (!(await dockerAvailable())) {
  describe('multiple connections', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  // Each start is kept as a promise, so `after` can stop an engine that was still starting when `before`
  // timed out. Tracking only the resolved engines left such a container running.
  const starting: Promise<RunningEngine>[] = []
  let manager: DatabaseManager | undefined

  const start = (engine: 'postgres' | 'mysql'): Promise<RunningEngine> => {
    const started = startEngine(engine, { timeout: 180_000 })
    starting.push(started)
    return started
  }

  describe('multiple connections', () => {
    before(async () => {
      const [pg, my] = await Promise.all([start('postgres'), start('mysql')])
      manager = createDatabaseManager(
        defineDatabaseConfig({
          default: 'main',
          connections: {
            main: postgres({ url: pg.url }),
            legacy: sqlite({ file: ':memory:' }),
            reports: mysql({ url: my.url }),
          },
        }),
      )
    }, { timeout: 300_000 })

    after(async () => {
      try {
        await manager?.close()
      } finally {
        // allSettled: a start that failed has already removed its own container.
        const settled = await Promise.allSettled(starting.splice(0))
        await Promise.all(settled.map((result) => (result.status === 'fulfilled' ? result.value.stop() : undefined)))
      }
    }, { timeout: 300_000 })

    it('lists the configured connection names', () => {
      assert.deepEqual([...(manager?.names ?? [])].toSorted(), ['legacy', 'main', 'reports'])
    })

    it('reads from PostgreSQL, SQLite and MySQL in one test', async () => {
      const db = manager!
      const table = `fct_multi_${Date.now().toString(36)}`
      const create = (label: string): string => `create table ${table} (id integer primary key, label ${label})`
      try {
        await db.connection('main').rawQuery(create('varchar(20)'))
        await db.connection('legacy').rawQuery(create('text'))
        await db.connection('reports').rawQuery(create('varchar(20)'))

        await db.from(table).insert({ id: 1, label: 'from-postgres' })
        await db.connection('legacy').from(table).insert({ id: 1, label: 'from-sqlite' })
        await db.connection('reports').from(table).insert({ id: 1, label: 'from-mysql' })

        assert.equal((await db.from(table).firstOrFail()).label, 'from-postgres', 'the default connection is main')
        assert.equal((await db.connection('main').from(table).firstOrFail()).label, 'from-postgres')
        assert.equal((await db.connection('legacy').from(table).firstOrFail()).label, 'from-sqlite')
        assert.equal((await db.connection('reports').from(table).firstOrFail()).label, 'from-mysql')
        assert.deepEqual(
          ['main', 'legacy', 'reports'].map((name) => db.connection(name).name),
          ['main', 'legacy', 'reports'],
        )
      } finally {
        await db.connection('main').rawQuery(`drop table if exists ${table}`).catch(() => undefined)
        await db.connection('reports').rawQuery(`drop table if exists ${table}`).catch(() => undefined)
      }
    })

    it('a transaction on one connection does not touch the others', async () => {
      const db = manager!
      const table = `fct_multi_trx_${Date.now().toString(36)}`
      try {
        await db.connection('main').rawQuery(`create table ${table} (id integer primary key)`)
        await db.connection('reports').rawQuery(`create table ${table} (id integer primary key)`)
        await db.connection('main').transaction(async (trx) => {
          await trx.from(table).insert({ id: 1 })
          await db.connection('reports').from(table).insert({ id: 9 })
        })
        assert.equal(await db.connection('main').from(table).count(), 1)
        assert.equal(await db.connection('reports').from(table).count(), 1)
        assert.equal(Number((await db.connection('reports').from(table).firstOrFail()).id), 9)
      } finally {
        await db.connection('main').rawQuery(`drop table if exists ${table}`).catch(() => undefined)
        await db.connection('reports').rawQuery(`drop table if exists ${table}`).catch(() => undefined)
      }
    })
  })
}
