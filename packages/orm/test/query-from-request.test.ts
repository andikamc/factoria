import { strict as assert } from 'node:assert'
import { rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeEach, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createMigrator, defineMigration } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { diffSchema, renderMigration, useDatabase } from '../src/index.ts'
import { exact, partial, queryFromRequest, range, scope } from '../src/query-from-request.ts'
import { forEachEngine } from './engines.ts'
import { Comment, MODELS, Post, User } from './fixtures/models.ts'

/** Creates the fixture tables from the models themselves (schema diff → migration source → run). */
async function migrate(db: DatabaseManager): Promise<void> {
  for (const table of ['comments', 'posts', 'profiles', 'role_user', 'roles', 'users', 'factoria_migrations']) await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier(table)}`)
  const generated = await loadMigration(renderMigration(await diffSchema(db, [...MODELS])))
  const pivot = defineMigration({
    up: ({ schema }) => {
      schema.createTable('role_user', (t) => {
        t.integer('role_id').references('roles', 'id', 'cascade')
        t.integer('user_id').references('users', 'id', 'cascade')
      })
    },
    down: ({ schema }) => {
      schema.dropTable('role_user')
    },
  })
  await createMigrator({ database: db, migrations: { '0001_models': generated, '0002_role_user': pivot } }).migrate()
}

const DATABASE = new URL('../../database/src/index.ts', import.meta.url).href
let generatedCount = 0

/** Writes a generated migration to a temp file and imports it, exactly as the migrator would load it. */
async function loadMigration(source: string) {
  const file = join(tmpdir(), `fct-orm-request-migration-${process.pid}-${++generatedCount}.ts`)
  writeFileSync(file, source.replace("'@factoria-js/database'", `'${DATABASE}'`))
  try {
    return ((await import(pathToFileURL(file).href)) as { default: ReturnType<typeof defineMigration> }).default
  } finally {
    rmSync(file, { force: true })
  }
}

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

/** Titles of rows in order, typed for assertions. */
const titles = (rows: readonly unknown[]): string[] => rows.map((row) => String((row as { title: unknown }).title))

/** Seeds two users, three posts and one comment. */
async function seed() {
  const ann = await User.create({ name: 'ann', email: 'ann@example.test' })
  const bo = await User.create({ name: 'bo', email: 'bo@example.test' })
  const first = await Post.create({ userId: ann.id, title: 'alpha', publishedOn: Temporal.PlainDate.from('2026-01-05') })
  await Post.create({ userId: bo.id, title: 'beta', publishedOn: Temporal.PlainDate.from('2026-02-10') })
  await Post.create({ userId: ann.id, title: 'gamma', publishedOn: Temporal.PlainDate.from('2026-03-15') })
  await Comment.create({ postId: first.id, body: 'nice' })
  return { ann, bo, first }
}

const postOptions = {
  allowedFilters: ['title', exact('author', 'userId'), range('publishedOn')],
  allowedSorts: ['title', 'publishedOn'],
  allowedIncludes: ['author', 'comments'],
}

forEachEngine('queryFromRequest', (engine) => {
  beforeEach(async () => {
    useDatabase(engine.db(), { lazyLoading: 'throw' })
    await migrate(engine.db())
  })

  it('applies an allowed exact filter and returns only matching rows', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { 'filter[title]': 'beta' }, postOptions).get()
    assert.deepEqual(titles(rows), ['beta'])
  })

  it('refuses a filter outside the allow-list and lists every bad name in meta', async () => {
    await seed()
    await assert.rejects(
      async () => queryFromRequest(Post, { 'filter[secret]': 'x', 'filter[other]': 'y', 'filter[title]': 'alpha' }, postOptions).get(),
      (error: unknown) => code('FCT_E157')(error) && JSON.stringify((error as { meta: unknown }).meta) === JSON.stringify({ filters: ['secret', 'other'] }),
    )
  })

  it('refuses disallowed sorts and includes and lists them in meta', async () => {
    await seed()
    await assert.rejects(
      async () => queryFromRequest(Post, { sort: '-id,title' }, postOptions).get(),
      (error: unknown) => code('FCT_E157')(error) && JSON.stringify((error as { meta: unknown }).meta) === JSON.stringify({ sorts: ['id'] }),
    )
    await assert.rejects(
      async () => queryFromRequest(Post, { include: 'author,secrets' }, postOptions).get(),
      (error: unknown) => code('FCT_E157')(error) && JSON.stringify((error as { meta: unknown }).meta) === JSON.stringify({ includes: ['secrets'] }),
    )
  })

  it('allows descending sort on an allowed name and applies it', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { sort: '-title' }, postOptions).get()
    assert.deepEqual(titles(rows), ['gamma', 'beta', 'alpha'])
  })

  it('applies defaultSort when the request has no sort', async () => {
    await seed()
    const rows = await queryFromRequest(Post, {}, { ...postOptions, defaultSort: '-title' }).get()
    assert.deepEqual(titles(rows), ['gamma', 'beta', 'alpha'])
  })

  it('range takes from,to and either side may be empty', async () => {
    await seed()
    const both = await queryFromRequest(Post, { 'filter[publishedOn]': '2026-01-01,2026-02-28' }, postOptions).get()
    assert.deepEqual(titles(both).toSorted(), ['alpha', 'beta'])
    const onlyFrom = await queryFromRequest(Post, { 'filter[publishedOn]': '2026-02-01,' }, postOptions).get()
    assert.deepEqual(titles(onlyFrom).toSorted(), ['beta', 'gamma'])
    const onlyTo = await queryFromRequest(Post, { 'filter[publishedOn]': ',2026-01-31' }, postOptions).get()
    assert.deepEqual(titles(onlyTo), ['alpha'])
  })

  it('a comma list on an exact filter becomes whereIn, and a repeated key does too', async () => {
    await seed()
    const fromList = await queryFromRequest(Post, { 'filter[title]': 'alpha,gamma' }, postOptions).get()
    assert.deepEqual(titles(fromList).toSorted(), ['alpha', 'gamma'])
    const fromArray = await queryFromRequest(Post, { 'filter[title]': ['alpha', 'beta'] }, postOptions).get()
    assert.deepEqual(titles(fromArray).toSorted(), ['alpha', 'beta'])
  })

  it('exact(name, column) filters on the column, not the request name', async () => {
    const { ann } = await seed()
    const rows = await queryFromRequest(Post, { 'filter[author]': String(ann.id) }, postOptions).get()
    assert.deepEqual(titles(rows).toSorted(), ['alpha', 'gamma'])
  })

  it('scope calls the caller function with the raw value', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { 'filter[long]': 'gamma' }, {
      allowedFilters: [scope('long', (query: ReturnType<typeof Post.query>, value: string | string[]) => (query.where as (attribute: string, value: unknown) => typeof query)('title', String(value)))],
    }).get()
    assert.deepEqual(titles(rows), ['gamma'])
  })

  it('injection attempts in names are refused, not executed', async () => {
    await seed()
    await assert.rejects(
      async () => queryFromRequest(Post, { 'filter[status) OR 1=1--]': 'x' }, postOptions).get(),
      (error: unknown) => code('FCT_E157')(error) && JSON.stringify((error as { meta: unknown }).meta) === JSON.stringify({ filters: ['status) OR 1=1--'] }),
    )
  })

  it('injection attempts in values are bound, so they match nothing', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { 'filter[title]': "x' OR '1'='1" }, postOptions).get()
    assert.deepEqual(rows, [])
  })

  it('include eager-loads allowed relations', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { 'filter[title]': 'alpha', include: 'comments' }, postOptions).get()
    assert.equal(rows.length, 1)
    const comments = (rows[0] as unknown as { comments: { body: string }[] }).comments
    assert.deepEqual(comments.map((comment) => comment.body), ['nice'])
  })

  it('refuses too many includes when maxIncludes is set', async () => {
    await seed()
    await assert.rejects(async () => queryFromRequest(Post, { include: 'author,comments' }, { ...postOptions, maxIncludes: 1 }).get(), code('FCT_E157'))
  })

  it('returns a chainable query: pagination runs after the request is applied', async () => {
    await seed()
    const page = await queryFromRequest(Post, { sort: 'title' }, postOptions).paginate(1, 2)
    assert.deepEqual(titles(page.data), ['alpha', 'beta'])
    const second = await queryFromRequest(Post, { sort: 'title' }, postOptions).paginate(2, 2)
    assert.deepEqual(titles(second.data), ['gamma'])
  })

  it('accepts an existing ORM query as the source', async () => {
    await seed()
    const rows = await queryFromRequest(User.query(), { 'filter[name]': 'bo' }, { allowedFilters: ['name'] }).get()
    assert.deepEqual(rows.map((row) => String(row.name)), ['bo'])
  })

  it('filters a model class directly by an allowed column', async () => {
    await seed()
    const rows = await queryFromRequest(User, { 'filter[email]': 'bo@example.test' }, { allowedFilters: ['email'] }).get()
    assert.equal(rows.length, 1)
  })

  it('partial() matches text literally: % and _ in the request are not wildcards', async () => {
    await seed()
    await Post.create({ userId: 1, title: '50%_off' })
    await Post.create({ userId: 1, title: '50 percent off' })
    const rows = await queryFromRequest(Post, { 'filter[title]': '50%_off' }, { allowedFilters: [partial('title')] }).get()
    assert.deepEqual(titles(rows), ['50%_off'])
  })

  it('partial() refuses more than one value with FCT_E042', async () => {
    await seed()
    await assert.rejects(async () => queryFromRequest(Post, { 'filter[title]': ['a', 'b'] }, { allowedFilters: [partial('title')] }).get(), code('FCT_E042'))
  })

  it('fields=a,b selects only the allowed attributes and keeps the primary key', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { fields: 'title' }, { allowedFilters: ['title'], allowedFields: ['title', 'publishedOn'] }).get()
    assert.deepEqual(titles(rows).toSorted(), ['alpha', 'beta', 'gamma'])
    // Post's primary key is a uuid string: the check is that it is present, not its type.
    assert.ok(rows.every((row) => typeof (row as { id: unknown }).id === 'string' && (row as { id: string }).id !== ''))
  })

  it('fields[<resource>] is read when the resource is named', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { 'fields[posts]': 'title' }, { allowedFilters: [], allowedFields: ['title'], resource: 'posts' }).get()
    assert.equal(rows.length, 3)
  })

  it('refuses a field outside allowedFields with FCT_E157 and lists it in meta', async () => {
    await seed()
    await assert.rejects(
      async () => queryFromRequest(Post, { fields: 'title,body' }, { allowedFilters: [], allowedFields: ['title'] }).get(),
      (error: unknown) => code('FCT_E157')(error) && JSON.stringify((error as { meta: unknown }).meta) === JSON.stringify({ fields: ['body'] }),
    )
  })

  it('ignores fields when allowedFields is not set', async () => {
    await seed()
    const rows = await queryFromRequest(Post, { fields: 'body' }, { allowedFilters: ['title'] }).get()
    assert.equal(rows.length, 3)
  })
})
