import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, rowOf, sqlite } from '../src/index.ts'
import type { DatabaseManager } from '../src/contracts.ts'

// The `json` option is per connection. SQLite runs in memory here; the MySQL and PostgreSQL cases are in the engine files.
async function open(json?: 'text' | 'object'): Promise<DatabaseManager> {
  const config = json === undefined ? sqlite({ file: ':memory:' }) : sqlite({ file: ':memory:', json })
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: config } }))
  await db.rawQuery('create table docs (id integer primary key, body json)')
  await db.rawQuery('insert into docs (id, body) values (1, ?), (2, ?), (3, ?), (4, ?)', [
    '{"title":"a","tags":["x","y"]}',
    'not json',
    null,
    '[1,2]',
  ])
  return db
}

describe('json option on sqlite()', () => {
  it('defaults to text: a json column comes back as the stored text', async () => {
    const db = await open()
    try {
      const rows = (await db.rawQuery('select body from docs where id = 1')).rows
      assert.equal(rows[0]?.body, '{"title":"a","tags":["x","y"]}')
    } finally {
      await db.close()
    }
  })

  it("json: 'object' returns the parsed value", async () => {
    const db = await open('object')
    try {
      const rows = (await db.rawQuery('select body from docs where id = 1')).rows
      assert.deepEqual(rows[0]?.body, { title: 'a', tags: ['x', 'y'] })
      const array = (await db.rawQuery('select body from docs where id = 4')).rows
      assert.deepEqual(array[0]?.body, [1, 2])
    } finally {
      await db.close()
    }
  })

  it("json: 'object' keeps invalid JSON text as text, and never fails the query", async () => {
    const db = await open('object')
    try {
      const rows = (await db.rawQuery('select body from docs where id = 2')).rows
      assert.equal(rows[0]?.body, 'not json')
    } finally {
      await db.close()
    }
  })

  it('a null json column stays null in both modes', async () => {
    for (const json of [undefined, 'object'] as const) {
      const db = await open(json)
      try {
        const rows = (await db.rawQuery('select body from docs where id = 3')).rows
        assert.equal(rows[0]?.body, null)
      } finally {
        await db.close()
      }
    }
  })

  it('rowOf().json() reads the parsed object and the text the default returns', async () => {
    for (const json of [undefined, 'object'] as const) {
      const db = await open(json)
      try {
        const row = (await db.rawQuery('select body from docs where id = 1')).rows[0]!
        assert.deepEqual(rowOf(row).json('body'), { title: 'a', tags: ['x', 'y'] })
      } finally {
        await db.close()
      }
    }
  })

  it('rowOf().json() throws FCT_E075 on invalid JSON text and returns null for null', async () => {
    const db = await open('object')
    try {
      const invalid = (await db.rawQuery('select body from docs where id = 2')).rows[0]!
      assert.throws(() => rowOf(invalid).json('body'), (error: { code?: string }) => error.code === 'FCT_E075')
      const absent = (await db.rawQuery('select body from docs where id = 3')).rows[0]!
      assert.equal(rowOf(absent).optional.json('body'), null)
    } finally {
      await db.close()
    }
  })
})
