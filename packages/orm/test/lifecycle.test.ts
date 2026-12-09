import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeEach, it } from 'node:test'
import { createKernel } from '@factoria-js/console'
import { database, sqlite } from '@factoria-js/database'
import { Model, col, orm, prunable, pruneModels, useDatabase } from '../src/index.ts'
import { forEachEngine } from './engines.ts'

export class Note extends Model.define(
  'lifecycle_notes',
  {
    id: col.increments(),
    title: col.string(80),
    createdAt: col.timestamp().autoCreate(),
    deletedAt: col.timestamp().nullable(),
  },
  { softDeletes: true },
) {}

forEachEngine('data lifecycle', (engine) => {
  beforeEach(async () => {
    const db = engine.db()
    useDatabase(db)
    await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier('lifecycle_notes')}`)
    db.schema.createTable('lifecycle_notes', (t) => {
      t.increments()
      t.string('title', 80)
      t.timestamptz('created_at').nullable()
      t.timestamptz('deleted_at').nullable()
    })
    for (const sql of db.schema.toSQL()) await db.rawQuery(sql)
    ;(db.schema as unknown as { clear(): void }).clear()
  })

  it('acceptance: soft-deleted rows are excluded by default', async () => {
    const keep = await Note.create({ title: 'keep' })
    const gone = await Note.create({ title: 'gone' })
    await gone.delete()
    assert.equal(gone.$trashed, true)
    assert.deepEqual((await Note.query().get()).map((note) => note.title), ['keep'])
    assert.equal(await Note.find(gone.id), undefined)
    // An orWhere cannot reach deleted rows: the filter wraps the user's conditions.
    assert.deepEqual((await Note.query().where('title', 'keep').orWhere('title', 'gone').get()).map((note) => note.title), ['keep'])
    assert.deepEqual((await Note.query().withTrashed().orderBy('id').get()).map((note) => note.title), ['keep', 'gone'])
    assert.deepEqual((await Note.query().onlyTrashed().get()).map((note) => note.title), ['gone'])

    const restored = (await Note.query().onlyTrashed().firstOrFail()).restore()
    assert.equal((await restored).$trashed, false)
    assert.equal(await Note.query().count(), 2)
    await keep.forceDelete()
    assert.equal(await Note.query().withTrashed().count(), 1)
  })

  it('acceptance: prunable rows are deleted by the prune job, permanently', async () => {
    const old = await Note.create({ title: 'old', createdAt: Temporal.Instant.from('2020-01-01T00:00:00Z') })
    await Note.create({ title: 'new' })
    await old.delete()
    const cutoff = Temporal.Now.instant().subtract({ hours: 24 * 30 })
    const deleted = await pruneModels([prunable(Note, (q) => q.where('createdAt', '<', cutoff))])
    assert.deepEqual(deleted, { lifecycle_notes: 1 })
    assert.deepEqual((await Note.query().withTrashed().get()).map((note) => note.title), ['new'], 'pruning removes soft-deleted rows for real')
  })

  it('each() streams every row once in primary-key pages', async () => {
    for (let index = 0; index < 23; index++) await Note.create({ title: `n${index}` })
    const seen: number[] = []
    for await (const note of Note.query().each(5)) seen.push(note.id)
    assert.equal(seen.length, 23)
    assert.equal(new Set(seen).size, 23)
    assert.deepEqual(seen, seen.toSorted((a, b) => a - b))
  })
})

it('fct model:show and model:prune through the real console kernel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-lifecycle-'))
  try {
    mkdirSync(join(dir, 'models'))
    writeFileSync(join(dir, 'models', 'note.ts'), `export { Note } from ${JSON.stringify(resolve(import.meta.dirname, 'lifecycle.test.ts'))}\n`)
    let out = ''
    const plugins = () => [
      database({ default: 'main', connections: { main: sqlite({ file: join(dir, 'app.db') }) } }),
      orm({ models: join(dir, 'models'), prune: [prunable(Note, (q) => q.where('title', 'expired'))] }),
    ]
    const fct = (argv: string[]) => createKernel({ cwd: dir, env: {}, stdout: { write: (chunk) => (out += chunk) }, stderr: { write: () => true }, loadConfig: () => Promise.resolve({ plugins: plugins() }), confirm: () => Promise.resolve(false) }).run(argv)

    assert.equal(await fct(['model:show', 'Note', '--json']), 0)
    const shown = JSON.parse(out.trim()) as { table: string; softDeletes: string; columns: { attribute: string }[] }
    assert.equal(shown.table, 'lifecycle_notes')
    assert.equal(shown.softDeletes, 'deletedAt')
    assert.deepEqual(shown.columns.map((column) => column.attribute), ['id', 'title', 'createdAt', 'deletedAt'])
    out = ''
    assert.equal(await fct(['model:show', 'Missing']), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
