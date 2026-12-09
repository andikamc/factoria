import { strict as assert } from 'node:assert'
import { beforeEach, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { Model, col, useDatabase } from '../src/index.ts'
import { forEachEngine } from './engines.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

export class Article extends Model.define(
  'ops_articles',
  {
    id: col.increments(),
    title: col.string(120),
    slug: col.string(60).nullable(),
    lockVersion: col.integer().default(0),
    tenantId: col.integer().default(1),
    deletedAt: col.timestamp().nullable(),
  },
  { version: 'lockVersion', softDeletes: true, slug: { from: 'title', maxLength: 60, scope: ['tenantId'] } },
) {}

export class Doc extends Model.define(
  'ops_docs',
  {
    id: col.increments(),
    title: col.string(120),
    slug: col.string(60).nullable(),
    lockVersion: col.integer().default(0),
  },
  { version: 'lockVersion', slug: { from: 'title', onUpdate: true, unique: false, maxLength: 60 } },
) {}

forEachEngine('locking and slugs', (engine) => {
  beforeEach(async () => {
    const db = engine.db()
    useDatabase(db)
    for (const table of ['ops_articles', 'ops_docs']) await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier(table)}`)
    db.schema.createTable('ops_articles', (t) => {
      t.increments()
      t.string('title', 120)
      t.string('slug', 60).nullable()
      t.integer('lock_version').default(0)
      t.integer('tenant_id').default(1)
      t.timestamptz('deleted_at').nullable()
    })
    db.schema.createTable('ops_docs', (t) => {
      t.increments()
      t.string('title', 120)
      t.string('slug', 60).nullable()
      t.integer('lock_version').default(0)
    })
    for (const sql of db.schema.toSQL()) await db.rawQuery(sql)
    ;(db.schema as unknown as { clear(): void }).clear()
  })

  it('a stale update is refused with FCT_E149 carrying the model and id', async () => {
    const first = await Doc.create({ title: 'Plan' })
    const stale = await Doc.findOrFail(first.id)
    first.title = 'Plan v2'
    await first.save()
    stale.title = 'Plan (other edit)'
    await assert.rejects(() => stale.save(), (error: unknown) => {
      if (!code('FCT_E149')(error)) return false
      const meta = (error as { meta: Record<string, unknown> }).meta
      return meta.model === 'ops_docs' && meta.id === first.id
    })
    assert.equal((await Doc.findOrFail(first.id)).title, 'Plan v2', 'the stale write changed nothing')
  })

  it('each applied save increments the version; the instance reflects it', async () => {
    const doc = await Doc.create({ title: 'Counted' })
    assert.equal(doc.lockVersion, 0)
    doc.title = 'Counted again'
    await doc.save()
    assert.equal(doc.lockVersion, 1)
    assert.equal((await Doc.findOrFail(doc.id)).lockVersion, 1)
  })

  it('a no-op save neither bumps the version nor writes', async () => {
    const doc = await Doc.create({ title: 'Still' })
    await doc.save()
    assert.equal(doc.lockVersion, 0)
    assert.equal((await Doc.findOrFail(doc.id)).lockVersion, 0)
  })

  it('soft delete is an update and checks the version too', async () => {
    const article = await Article.create({ title: 'Gone soon' })
    const stale = await Article.findOrFail(article.id)
    article.title = 'Renamed'
    await article.save()
    await assert.rejects(() => stale.delete(), code('FCT_E149'))
    await article.delete()
    assert.equal(await Article.find(article.id), undefined)
    const trashed = await Article.query().withTrashed().where('id', article.id).firstOrFail()
    assert.equal(trashed.lockVersion, 2, 'rename and soft delete each bumped it')
  })

  it('slugs are generated on create, suffixed -2, -3 on collision, and stay fixed on update', async () => {
    const a = await Article.create({ title: 'Hello World' })
    const b = await Article.create({ title: 'Hello World' })
    const c = await Article.create({ title: 'Hello World' })
    assert.equal(a.slug, 'hello-world')
    assert.equal(b.slug, 'hello-world-2')
    assert.equal(c.slug, 'hello-world-3')
    a.title = 'Something else'
    await a.save()
    assert.equal(a.slug, 'hello-world', 'no onUpdate: the slug is not regenerated')
  })

  it('Unicode: diacritics are removed and letters kept', async () => {
    const article = await Article.create({ title: 'Café Ünïcode' })
    assert.equal(article.slug, 'cafe-unicode')
  })

  it('an empty or symbol-only title falls back to untitled, with collisions still suffixed', async () => {
    const first = await Article.create({ title: '!!!' })
    const second = await Article.create({ title: '   ' })
    assert.equal(first.slug, 'untitled')
    assert.equal(second.slug, 'untitled-2')
  })

  it('maxLength includes the suffix and never leaves a trailing dash', async () => {
    // 100 characters: fits the title column (string(120)) yet is longer than the slug's maxLength (60).
    const long = 'word '.repeat(20)
    const one = await Article.create({ title: long, tenantId: 9 })
    const two = await Article.create({ title: long, tenantId: 9 })
    assert.ok(one.slug!.length <= 60)
    assert.ok(two.slug!.length <= 60)
    assert.ok(two.slug!.endsWith('-2'), `second slug takes the suffix, got ${two.slug}`)
    assert.ok(!two.slug!.includes('--'), 'no doubled dash')
    assert.ok(!one.slug!.endsWith('-'), 'no trailing dash')
  })

  it('scope: the same slug may exist in another tenant', async () => {
    const mine = await Article.create({ title: 'Shared', tenantId: 1, slug: null })
    const theirs = await Article.create({ title: 'Shared', tenantId: 2, slug: null })
    assert.equal(mine.slug, 'shared')
    assert.equal(theirs.slug, 'shared')
  })

  it('onUpdate regenerates the slug on save, excluding the row itself', async () => {
    const doc = await Doc.create({ title: 'Draft' })
    assert.equal(doc.slug, 'draft')
    doc.title = 'Final'
    await doc.save()
    assert.equal(doc.slug, 'final')
    doc.title = 'Final'
    await doc.save()
    assert.equal(doc.slug, 'final', 'saving again keeps its own slug, not -2')
  })
})
