import { strict as assert } from 'node:assert'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, rowOf } from '../src/index.ts'
import { postgres } from '../src/drivers/index.ts'
import { runDatabaseConformance } from '../src/conformance/index.ts'
import { dockerAvailable, startEngine } from '../src/conformance/engines.ts'
import type { RunningEngine } from '../src/conformance/engines.ts'

// CI entry: PostgreSQL 17 in a throwaway container started with the docker CLI (ADR 0009).
// Without docker the suite is skipped with the reason, unless FCT_REQUIRE_DOCKER=1 (then it fails).
if (!(await dockerAvailable())) {
  describe('@factoria-js/database conformance: postgres', () => {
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

  // The suite's own `after` closes the pool first (inner hooks run before outer ones); then the container goes.
  describe('postgres container', () => {
    after(async () => {
      await engine?.stop()
      engine = undefined
    }, { timeout: 60_000 })

    runDatabaseConformance({
      name: 'postgres',
      timeout: 120_000,
      connection: async () => {
        engine = await startEngine('postgres')
        return postgres({ url: engine.url })
      },
    })

    // The json option on a real PostgreSQL jsonb column; the default and invalid text are covered on SQLite (json-option.test.ts).
    it('json: object parses a jsonb column', async () => {
      const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: postgres({ url: engine!.url, json: 'object' }) } }))
      try {
        await db.rawQuery('create table if not exists json_option_probe (id integer primary key, body jsonb)')
        await db.rawQuery('delete from json_option_probe')
        await db.rawQuery("insert into json_option_probe (id, body) values (1, '{\"a\":[1,2]}')")
        const row = (await db.rawQuery('select body from json_option_probe where id = 1')).rows[0]!
        assert.deepEqual(rowOf(row).json('body'), { a: [1, 2] })
        assert.deepEqual(row.body, { a: [1, 2] })
      } finally {
        await db.close()
      }
    })
  })
}
