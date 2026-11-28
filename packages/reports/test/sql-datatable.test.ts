/**
 * sqlDatatable and lookupPage over a client SQL statement, on SQLite. One test per behaviour.
 */
import { strict as assert } from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { lookupPage, sqlDatatable } from '../src/index.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

const SQL = 'select id, name, city, status from people'
const options = { columns: ['id', 'name', 'city', 'status'], orderable: ['id', 'name', 'status'], searchable: ['name', 'city'] }

describe('sqlDatatable and lookupPage [sqlite]', () => {
  let db: DatabaseManager

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    await db.rawQuery('create table people (id integer primary key, name text, city text, status text)')
    await db.rawQuery(
      "insert into people (id, name, city, status) values (1, 'Ana', 'Jakarta', 'paid'), (2, 'Bo 50%', 'Bandung', 'void'), (3, 'Budi_X', 'Jakarta', 'paid'), (4, 'Di', 'Surabaya', 'paid'), (5, 'Cy', 'Bandung', 'void')",
    )
  })
  afterEach(async () => {
    await db.close()
  })

  it('maps the DataTables protocol: draw echoed, recordsTotal and recordsFiltered, rows in data', async () => {
    const response = await sqlDatatable(db, SQL, options, { draw: '7', start: '1', length: '2', order: [{ column: 0, dir: 'asc' }] })
    assert.equal(response.draw, 7)
    assert.equal(response.recordsTotal, 5)
    assert.equal(response.recordsFiltered, 5)
    assert.deepEqual(
      response.data.map((row) => row.id),
      [2, 3],
    )
  })

  it('caps length at maxLength', async () => {
    const response = await sqlDatatable(db, SQL, { ...options, maxLength: 3 }, { start: 0, length: 10, order: [{ column: 'id' }] })
    assert.deepEqual(
      response.data.map((row) => row.id),
      [1, 2, 3],
    )
  })

  it('searches the searchable columns and counts recordsFiltered', async () => {
    const response = await sqlDatatable(db, SQL, options, { search: { value: 'bandung' }, order: [{ column: 'id' }] })
    assert.equal(response.recordsTotal, 5)
    assert.equal(response.recordsFiltered, 2)
    assert.deepEqual(
      response.data.map((row) => row.id),
      [2, 5],
    )
  })

  it('treats LIKE wildcards in the search text literally', async () => {
    assert.equal((await sqlDatatable(db, SQL, options, { search: '50%' })).recordsFiltered, 1)
    assert.equal((await sqlDatatable(db, SQL, options, { search: '_' })).recordsFiltered, 1)
  })

  it('orders by position and by declared name', async () => {
    const byPosition = await sqlDatatable(db, SQL, options, { order: [{ column: 0, dir: 'desc' }] })
    assert.deepEqual(
      byPosition.data.map((row) => row.id),
      [5, 4, 3, 2, 1],
    )
    const byName = await sqlDatatable(db, SQL, options, { order: [{ column: 'name', dir: 'asc' }] })
    assert.deepEqual(
      byName.data.map((row) => row.name),
      ['Ana', 'Bo 50%', 'Budi_X', 'Cy', 'Di'],
    )
  })

  it('refuses an order on a column that is not orderable, or a position out of range, with FCT_E128', async () => {
    await assert.rejects(() => sqlDatatable(db, SQL, options, { order: [{ column: 'city' }] }), code('FCT_E128'))
    await assert.rejects(() => sqlDatatable(db, SQL, options, { order: [{ column: 9 }] }), code('FCT_E128'))
  })

  it('refuses a column name that is not plain, from pageClientSql, with FCT_E141', async () => {
    const injected = { columns: ['id', 'name; drop table people'], orderable: ['id', 'name; drop table people'] }
    await assert.rejects(() => sqlDatatable(db, SQL, injected, { order: [{ column: 'name; drop table people' }] }), code('FCT_E141'))
    await assert.rejects(() => sqlDatatable(db, SQL, { columns: ['id'], searchable: ['id) or 1=1 --'] }, { search: 'x' }), code('FCT_E141'))
    assert.equal((await db.rawQuery<{ n: number }>('select count(*) as n from people')).rows[0]?.n, 5)
  })

  it('lookupPage pages results with more and total', async () => {
    const first = await lookupPage(db, SQL, { search: ['name'], order: 'id', pageSize: 2 }, { page: 1 })
    assert.deepEqual(
      first.results.map((row) => row.id),
      [1, 2],
    )
    assert.equal(first.more, true)
    assert.equal(first.total, 5)
    const last = await lookupPage(db, SQL, { search: ['name'], order: 'id', pageSize: 2 }, { page: 3 })
    assert.deepEqual(
      last.results.map((row) => row.id),
      [5],
    )
    assert.equal(last.more, false)
  })

  it('lookupPage treats a page below 1 or a fraction as page 1', async () => {
    for (const page of [0, -4, 1.5]) {
      const result = await lookupPage(db, SQL, { search: ['name'], order: 'id', pageSize: 2 }, { page })
      assert.deepEqual(
        result.results.map((row) => row.id),
        [1, 2],
      )
    }
  })

  it('lookupPage trims the term and searches nothing for an empty term', async () => {
    const trimmed = await lookupPage(db, SQL, { search: ['name'] }, { term: '  budi  ' })
    assert.deepEqual(
      trimmed.results.map((row) => row.id),
      [3],
    )
    const empty = await lookupPage(db, SQL, { search: ['name'] }, { term: '   ' })
    assert.equal(empty.total, 5)
  })

  it('lookupPage caps pageSize at 100 and defaults it to 20', async () => {
    const huge = await lookupPage(db, SQL, { search: ['name'], pageSize: 500 }, {})
    assert.equal(huge.results.length, 5)
    const dflt = await lookupPage(db, SQL, { search: ['name'] }, {})
    assert.equal(dflt.more, false)
  })
})
