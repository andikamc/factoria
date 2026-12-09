import { strict as assert } from 'node:assert'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, rowOf } from '../src/index.ts'
import { mysql } from '../src/drivers/index.ts'
import { runDatabaseConformance } from '../src/conformance/index.ts'
import { dockerAvailable, startEngine } from '../src/conformance/engines.ts'
import type { RunningEngine } from '../src/conformance/engines.ts'

// CI entry: MySQL 8.4 in a throwaway container started with the docker CLI (ADR 0009).
// Without docker the suite is skipped with the reason, unless FCT_REQUIRE_DOCKER=1 (then it fails).
if (!(await dockerAvailable())) {
  describe('@factoria-js/database conformance: mysql', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  let engine: RunningEngine | undefined

  describe('mysql container', () => {
    after(async () => {
      await engine?.stop()
      engine = undefined
    }, { timeout: 60_000 })

    runDatabaseConformance({
      name: 'mysql',
      timeout: 120_000,
      connection: async () => {
        engine = await startEngine('mysql')
        return mysql({ url: engine.url })
      },
    })

    // The json option on a real MySQL json column; the default and invalid text are covered on SQLite (json-option.test.ts).
    it('json: object parses a json column', async () => {
      const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ url: engine!.url, json: 'object' }) } }))
      try {
        await db.rawQuery('create table if not exists json_option_probe (id integer primary key, body json)')
        await db.rawQuery('delete from json_option_probe')
        await db.rawQuery("insert into json_option_probe (id, body) values (1, '{\"a\":[1,2]}')")
        const row = (await db.rawQuery('select body from json_option_probe where id = 1')).rows[0]!
        assert.deepEqual(rowOf(row).json('body'), { a: [1, 2] })
        assert.deepEqual(row.body, { a: [1, 2] })
      } finally {
        await db.close()
      }
    })

    // A backslash in a DDL default or enum value is doubled for MySQL's default sql_mode; the server must accept the table.
    it('ddl: a backslash in a column default and enum value is stored as written', async () => {
      const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: mysql({ url: engine!.url }) } }))
      try {
        await db.rawQuery('drop table if exists backslash_default_probe')
        await db.rawQuery("create table backslash_default_probe (id integer primary key, path varchar(40) not null default 'C:\\\\', kind enum('a\\\\', 'it\\\\''s') not null)")
        await db.rawQuery("insert into backslash_default_probe (id, kind) values (1, 'a\\\\')")
        const row = (await db.rawQuery('select path, kind from backslash_default_probe where id = 1')).rows[0]!
        assert.equal(row.path, 'C:\\')
        assert.equal(row.kind, 'a\\')
      } finally {
        await db.rawQuery('drop table if exists backslash_default_probe').catch(() => undefined)
        await db.close()
      }
    })
  })
}
