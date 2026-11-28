import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'
import { compileUpsert, createDatabaseManager, defineDatabaseConfig, mysqlDialect, postgresDialect, sqlite } from '@factoria-js/database'
import type { DatabaseManager, Dialect } from '@factoria-js/database'
import { writesSuite } from './writes-suite.ts'

describe('@factoria-js/orm writes [sqlite]', () => {
  let db: DatabaseManager | undefined
  before(() => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  })
  after(async () => {
    await db?.close()
  })
  writesSuite({ db: () => db!, concurrency: 25 })
})

describe('upsert SQL per dialect', () => {
  const sqliteDialect = sqlite({ file: ':memory:' }).dialect
  const cases: readonly [string, Dialect, string][] = [
    ['postgres', postgresDialect, 'insert into "t" ("code", "name") values ($1, $2), ($3, $4) on conflict ("code") do update set "name" = excluded."name"'],
    ['sqlite', sqliteDialect, 'insert into "t" ("code", "name") values (?, ?), (?, ?) on conflict ("code") do update set "name" = excluded."name"'],
    ['mysql', mysqlDialect, 'insert into `t` (`code`, `name`) values (?, ?), (?, ?) on duplicate key update `name` = if(`code` <=> values(`code`), values(`name`), `name`)'],
  ]
  for (const [name, dialect, expected] of cases) {
    it(name, () => {
      assert.equal(compileUpsert(dialect, 't', ['code', 'name'], [['a', 1], ['b', 2]], ['code'], ['name']).sql, expected)
    })
  }

  it('do nothing when nothing is updated', () => {
    assert.match(compileUpsert(postgresDialect, 't', ['code'], [['a']], ['code'], []).sql, /on conflict \("code"\) do nothing$/)
    assert.match(compileUpsert(mysqlDialect, 't', ['code'], [['a']], ['code'], []).sql, /on duplicate key update `code` = `code`$/)
  })

  it('unknown dialects throw FCT_E075', () => {
    for (const name of ['mssql', 'oracle']) {
      assert.throws(() => compileUpsert({ ...postgresDialect, name }, 't', ['code'], [['a']], ['code'], []), (error: unknown) => (error as { code?: string }).code === 'FCT_E075')
    }
  })
})
