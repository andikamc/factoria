import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '../src/index.ts'
import type { DatabaseManager } from '../src/index.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

describe('query builder wave 1 [sqlite]', () => {
  let db: DatabaseManager

  before(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    await db.rawQuery('create table people (id integer primary key, code text not null unique, name text not null, score integer)')
    await db.rawQuery('create table pets (id integer primary key, owner_id integer not null, species text not null)')
  })

  after(async () => {
    await db.close()
  })

  it('upsert inserts new rows and updates the given columns of existing ones', async () => {
    const people = db.from('people')
    await people.insert({ code: 'A', name: 'Ann', score: 1 })
    const affected = await db.from('people').upsert([{ code: 'A', name: 'Anne', score: 9 }, { code: 'B', name: 'Bob', score: 2 }], { uniqueBy: ['code'], update: ['name'] })
    assert.equal(affected, 2)
    const rows = await db.from('people').select('code', 'name', 'score').orderBy('code').get()
    assert.deepEqual(rows.map((row) => [row.code, row.name, row.score]), [['A', 'Anne', 1], ['B', 'Bob', 2]])
  })

  it('upsert with update: [] leaves existing rows unchanged', async () => {
    await db.from('people').upsert([{ code: 'A', name: 'Other', score: 0 }], { uniqueBy: ['code'], update: [] })
    const row = await db.from('people').where('code', 'A').first()
    assert.equal(row?.name, 'Anne')
  })

  it('upsert resolves 0 for empty rows and chunks the rest', async () => {
    assert.equal(await db.from('people').upsert([], { uniqueBy: ['code'] }), 0)
    const rows = Array.from({ length: 5 }, (_, index) => ({ code: `C${index}`, name: 'x', score: index }))
    assert.equal(await db.from('people').upsert(rows, { uniqueBy: ['code'], chunkSize: 2 }), 5)
  })

  it('insertOrIgnore skips conflicting rows and inserts the rest', async () => {
    const inserted = await db.from('people').insertOrIgnore([{ code: 'A', name: 'Dup', score: 5 }, { code: 'Z', name: 'Zed', score: 6 }])
    assert.equal(inserted, 1)
    assert.equal((await db.from('people').where('code', 'A').first())?.name, 'Anne')
    assert.equal(await db.from('people').insertOrIgnore([]), 0)
  })

  it('chunkById yields ascending keyset batches and stops after a short batch', async () => {
    await db.from('pets').insert([1, 2, 3, 4, 5].map((id) => ({ id, owner_id: 1, species: id % 2 === 0 ? 'cat' : 'dog' })))
    const batches: number[][] = []
    for await (const batch of db.from('pets').where('owner_id', 1).chunkById(2)) batches.push(batch.map((row) => Number(row.id)))
    assert.deepEqual(batches, [[1, 2], [3, 4], [5]])
  })

  it('chunkById starts after a given key and refuses orderBy, limit and offset', async () => {
    const ids: number[] = []
    for await (const batch of db.from('pets').chunkById(10, { after: 3 })) for (const row of batch) ids.push(Number(row.id))
    assert.deepEqual(ids, [4, 5])
    assert.throws(() => db.from('pets').orderBy('id').chunkById(2), code('FCT_E075'))
    assert.throws(() => db.from('pets').limit(2).chunkById(2), code('FCT_E075'))
    assert.throws(() => db.from('pets').offset(2).chunkById(2), code('FCT_E075'))
  })

  it('min, max and sum use the where clause and return null for no rows', async () => {
    assert.equal(await db.from('people').min('score'), 0)
    assert.equal(await db.from('people').max('score'), 6)
    assert.equal(await db.from('people').where('code', 'nobody').max('score'), null)
    assert.equal(await db.from('people').where('code', 'nobody').sum('score'), null)
    assert.equal(Number(await db.from('people').where('score', '>', 0).sum('score')), 19)
  })

  it('min, max and sum refuse groupBy', async () => {
    await assert.rejects(() => db.from('people').groupBy('code').min('score'), code('FCT_E075'))
  })

  it('join accepts several ANDed conditions, and an empty list fails', async () => {
    await db.from('pets').insert([{ id: 10, owner_id: 2, species: 'fish' }])
    const rows = await db.from('people').select('people.code', 'pets.species').join('pets', [['people.id', '=', 'pets.owner_id'], ['pets.species', '!=', 'people.name']]).orderBy('pets.id').get()
    assert.ok(rows.length > 0)
    assert.throws(() => db.from('people').join('pets', []), code('FCT_E075'))
    assert.throws(() => db.from('people').leftJoin('pets', []), code('FCT_E075'))
  })

  it('a bad cursor throws FCT_E142 with a message the client can see', async () => {
    await assert.rejects(() => db.from('people').orderBy('id').cursorPaginate(2, 'bad!'), (error: unknown) => code('FCT_E142')(error) && (error as { expose?: boolean }).expose === true)
  })
})
