import { strict as assert } from 'node:assert'
import { beforeEach, it } from 'node:test'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { runSearchConformance } from '../src/conformance.ts'
import { databaseSearchDriver, searchable, terms } from '../src/index.ts'
import { forEachEngine } from './engines.ts'

export class Report extends Model.define(
  'search_reports',
  { id: col.increments(), title: col.string(200), body: col.text(), region: col.string(40), deletedAt: col.timestamp().nullable() },
  { softDeletes: true },
) {}

it('terms() reduces any input to plain words', () => {
  assert.deepEqual(terms('  October "revenue" OR 1=1 -- NEAR(x)'), ['october', 'revenue', 'or', '1', '1', 'near', 'x'])
  assert.deepEqual(terms('***'), [])
})

forEachEngine('search', (engine) => {
  runSearchConformance({ name: engine.name, driver: () => databaseSearchDriver(() => engine.db()) })

  beforeEach(async () => {
    const db = engine.db()
    useDatabase(db)
    for (const table of ['search_reports', 'factoria_search_search_reports', 'factoria_search_outbox']) await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier(table)}`)
    db.schema.createTable('search_reports', (t) => {
      t.increments()
      t.string('title', 200)
      t.text('body')
      t.string('region', 40)
      t.timestamptz('deleted_at').nullable()
    })
    for (const sql of db.schema.toSQL()) await db.rawQuery(sql)
    ;(db.schema as unknown as { clear(): void }).clear()
  })

  it('acceptance: the sample search ranks, filters, excludes soft-deleted models, and updates through the outbox', async () => {
    const db = engine.db()
    const reports = searchable(Report, { fields: { title: { weight: 3 }, body: {} }, filters: ['region'] }, { driver: databaseSearchDriver(() => db), database: () => db })
    const first = await Report.create({ title: 'October revenue', body: 'the month in numbers', region: 'west-java' })
    const second = await Report.create({ title: 'Weekly notes', body: 'october revenue was fine', region: 'west-java' })
    const third = await Report.create({ title: 'October revenue east', body: 'other region', region: 'bali' })
    for (const report of [first, second, third]) await reports.queue(report, 'upsert')
    assert.equal(await reports.flushOutbox(), 3)

    const hits = await reports.search('october revenue').get()
    assert.equal(hits.length, 3)
    assert.ok(hits.findIndex((hit) => hit.id === second.id) > 0, 'title matches outrank the body-only match')
    assert.deepEqual((await reports.search('october revenue').where('region', 'west-java').get()).map((hit) => hit.id).toSorted(), [first.id, second.id].toSorted())

    // A rolled-back transaction leaves nothing in the outbox; a committed one indexes.
    await db.transaction(async (trx) => {
      const draft = await Report.create({ title: 'October draft', body: 'x', region: 'bali' }, trx)
      await reports.queue(draft, 'upsert', trx)
      await trx.rollback()
    }).catch(() => undefined)
    assert.equal(await reports.flushOutbox(), 0)

    await third.delete()
    await reports.queue(third, 'upsert')
    await reports.flushOutbox()
    assert.equal((await reports.search('east').get()).length, 0, 'soft-deleted models leave the index')

    const page = await reports.search('october revenue').paginate(1, 1)
    assert.equal(page.total, 2)
    assert.equal(page.data.length, 1)

    assert.equal(await reports.importAll(10), 2)
    await reports.clear()
    assert.equal((await reports.search('october').get()).length, 0)
  })
})
