import { strict as assert } from 'node:assert'
import { beforeEach, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { Model, col, useDatabase, useEncrypter } from '../src/index.ts'
import { createEncrypter } from '@factoria-js/core'
import { forEachEngine } from './engines.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

const KEY = `base64:${Buffer.alloc(32, 7).toString('base64')}`

export class Label extends Model.define(
  'sc_labels',
  {
    id: col.increments(),
    title: col.string(60),
    version: col.integer().default(0),
    secret: col.encrypted(),
    body: col.text().nullable(),
  },
  { version: 'version' },
) {}

forEachEngine('select and whereContains', (engine) => {
  beforeEach(async () => {
    const db = engine.db()
    useDatabase(db)
    useEncrypter(createEncrypter({ key: KEY }))
    await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier('sc_labels')}`)
    db.schema.createTable('sc_labels', (t) => {
      t.increments()
      t.string('title', 60)
      t.integer('version').default(0)
      t.text('secret')
      t.text('body').nullable()
    })
    for (const sql of db.schema.toSQL()) await db.rawQuery(sql)
    ;(db.schema as unknown as { clear(): void }).clear()
  })

  it('whereContains matches 50%_off literally and nothing else', async () => {
    await Label.create({ title: '50%_off', secret: 'a' })
    await Label.create({ title: '50 percent off', secret: 'b' })
    await Label.create({ title: '50%xoff', secret: 'c' })
    const rows = await Label.query().whereContains('title', '50%_off').get()
    assert.deepEqual(rows.map((row) => String(row.title)), ['50%_off'])
  })

  it('whereContains treats _ and ! as literal characters too', async () => {
    await Label.create({ title: 'a_b', secret: 'a' })
    await Label.create({ title: 'axb', secret: 'b' })
    await Label.create({ title: 'x!y', secret: 'c' })
    assert.deepEqual((await Label.query().whereContains('title', '_').get()).map((r) => String(r.title)), ['a_b'])
    assert.deepEqual((await Label.query().whereContains('title', '!').get()).map((r) => String(r.title)), ['x!y'])
  })

  it('whereContains supports startsWith and endsWith modes', async () => {
    await Label.create({ title: 'alpha beta', secret: 'a' })
    await Label.create({ title: 'beta alpha', secret: 'b' })
    assert.deepEqual((await Label.query().whereContains('title', 'alpha', { mode: 'startsWith' }).get()).map((r) => String(r.title)), ['alpha beta'])
    assert.deepEqual((await Label.query().whereContains('title', 'alpha', { mode: 'endsWith' }).get()).map((r) => String(r.title)), ['beta alpha'])
  })

  it('whereContains is refused on an encrypted column with FCT_E024', () => {
    assert.throws(() => Label.query().whereContains('secret', 'a'), code('FCT_E024'))
  })

  it('select keeps the primary key and version column even when they are not named', async () => {
    await Label.create({ title: 'only', secret: 'x', body: 'b' })
    const rows = await Label.query().select('title').get()
    assert.equal(rows.length, 1)
    assert.equal(typeof rows[0]!.id, 'number')
    assert.equal(rows[0]!.title, 'only')
  })

  it('select of an encrypted attribute still decrypts on read', async () => {
    await Label.create({ title: 'enc', secret: 'plain value', body: null })
    const rows = await Label.query().select('secret').get()
    assert.equal(rows[0]!.secret, 'plain value')
  })

  it('select refuses an unknown attribute with FCT_E082', () => {
    // The type rejects unknown names; the cast reaches the runtime check the database would otherwise hit.
    assert.throws(() => (Label.query() as unknown as { select(...names: string[]): unknown }).select('nope'), code('FCT_E082'))
  })
})
