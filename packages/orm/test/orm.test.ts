import { strict as assert } from 'node:assert'
import { rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { beforeEach, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createMigrator, defineMigration } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { defineFactory, diffSchema, renderMigration, useDatabase } from '../src/index.ts'
import { forEachEngine } from './engines.ts'
import { Comment, MODELS, Post, Profile, Role, User } from './fixtures/models.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

/** Creates the fixture tables from the models themselves (schema diff → migration source → run). */
async function migrate(db: DatabaseManager): Promise<void> {
  // Children first, so foreign keys never block the drops.
  for (const table of ['role_user', 'comments', 'posts', 'profiles', 'roles', 'users', 'factoria_migrations']) await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier(table)}`)
  // The tables come from the models themselves: schema diff → generated migration → migrator.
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
  const file = join(tmpdir(), `fct-orm-migration-${process.pid}-${++generatedCount}.ts`)
  writeFileSync(file, source.replace("'@factoria-js/database'", `'${DATABASE}'`))
  try {
    return ((await import(pathToFileURL(file).href)) as { default: ReturnType<typeof defineMigration> }).default
  } finally {
    rmSync(file, { force: true })
  }
}

forEachEngine('@factoria-js/orm', (engine) => {
  beforeEach(async () => {
    const db = engine.db()
    useDatabase(db, { lazyLoading: 'throw' })
    await migrate(db)
  })

  it('CRUD: create, find, update only changed attributes, delete', async () => {
    const ann = await User.create({ name: 'ann', email: 'ann@example.test' })
    assert.equal(ann.$exists, true)
    assert.equal(typeof ann.id, 'number')
    assert.ok(ann.createdAt instanceof Temporal.Instant, 'createdAt is set on insert')
    assert.equal(ann.isAdmin, false, 'column default')

    const found = await User.findOrFail(ann.id)
    assert.equal(found.email, 'ann@example.test')
    found.name = 'Ann'
    await found.save()
    assert.equal((await User.findOrFail(ann.id)).name, 'Ann')

    await found.delete()
    assert.equal(await User.find(ann.id), undefined)
    await assert.rejects(() => User.findOrFail(ann.id), code('FCT_E073'))
  })

  it('UUIDv7 primary keys are generated in insert order (#31)', async () => {
    const user = await User.create({ name: 'bo', email: 'bo@example.test' })
    const first = await Post.create({ userId: user.id, title: 'first' })
    const second = await Post.create({ userId: user.id, title: 'second' })
    assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.ok(first.id < second.id, 'UUIDv7 sorts by creation time')
  })

  it('relations load with with(), including nested and many-to-many', async () => {
    const ann = await User.create({ name: 'ann', email: 'ann@example.test' })
    const bob = await User.create({ name: 'bob', email: 'bob@example.test' })
    await ann.related('profile').create({ bio: 'hello' })
    const post = (await ann.related('posts').create({ title: 'p1' })) as Post
    await ann.related('posts').create({ title: 'p2' })
    await post.related('comments').create({ body: 'c1' })
    await post.related('comments').create({ body: 'c2' })
    const admin = await Role.create({ name: 'admin' })
    const editor = await Role.create({ name: 'editor' })
    await ann.related('roles').attach([admin.id, editor.id, admin.id])
    await bob.related('roles').attach([editor.id])

    const users = await User.query().with('posts.comments', 'profile', 'roles').orderBy('id').get()
    assert.deepEqual(users.map((user) => user.posts.length), [2, 0])
    assert.equal(users[0]!.profile?.bio, 'hello')
    assert.equal(users[1]!.profile, null)
    const p1 = users[0]!.posts.find((candidate) => candidate.title === 'p1')!
    assert.deepEqual(p1.comments.map((comment) => comment.body).toSorted(), ['c1', 'c2'])
    assert.deepEqual(users[0]!.roles.map((role) => role.name).toSorted(), ['admin', 'editor'], 'attach skips existing pairs')
    assert.deepEqual(users[1]!.roles.map((role) => role.name), ['editor'])

    const withAuthor = await Post.query().with('author').where('title', 'p2').firstOrFail()
    assert.equal(withAuthor.author?.name, 'ann')
    assert.equal(await editor.related('users').query().count(), 2)
    assert.equal(await ann.related('roles').detach([admin.id]), 1)
    assert.equal(await Comment.query().count(), 2)
    assert.equal((await Profile.query().with('user').firstOrFail()).user?.email, 'ann@example.test')
  })

  it('scopes and the typed query builder', async () => {
    await User.create({ name: 'ann', email: 'ann@example.test' })
    await User.create({ name: 'bob', email: 'bob@example.test', active: false })
    assert.deepEqual((await User.query().apply(User.active).get()).map((user) => user.name), ['ann'])
    const page = await User.query().orderBy('name').paginate(1, 1)
    assert.equal(page.total, 2)
    assert.equal(page.data[0]!.name, 'ann')
    const cursor = await User.query().orderBy('id').cursorPaginate(1)
    assert.equal((await User.query().orderBy('id').cursorPaginate(1, cursor.next)).data[0]!.name, 'bob')
    assert.equal(await User.query().where('active', false).update({ active: true }), 1)
    assert.equal(await User.query().apply(User.active).count(), 2)
  })

  it('reading an unloaded relation throws and names the model and relation', async () => {
    const ann = await User.create({ name: 'ann', email: 'ann@example.test' })
    const loaded = await User.findOrFail(ann.id)
    assert.throws(
      () => loaded.posts,
      (error: unknown) => code('FCT_E080')(error) && /User\.posts/.test((error as Error).message) && /with\('posts'\)/.test((error as Error).message),
    )
    await loaded.load('posts')
    assert.deepEqual(loaded.posts, [])

    // Production mode logs and returns an empty relation instead.
    const warnings: unknown[] = []
    useDatabase(engine.db(), { lazyLoading: 'log', logger: { warn: (data: unknown) => warnings.push(data) } as never })
    const again = await User.findOrFail(ann.id)
    assert.deepEqual(again.posts, [])
    assert.equal(again.profile, null)
    assert.equal(warnings.length, 2)
  })

  it('mass assignment: fill() keeps only listed attributes, so isAdmin from input is ignored', async () => {
    const requestBody: unknown = { name: 'eve', email: 'eve@example.test', isAdmin: true, id: 999 }
    // oxlint mistakes Model.fill for Array#fill.
    // eslint-disable-next-line unicorn/no-array-fill-with-reference-type
    const user = await User.create(User.fill(requestBody, ['name', 'email']) as { name: string; email: string })
    assert.equal(user.isAdmin, false)
    assert.notEqual(user.id, 999)
    await assert.rejects(async () => User.create('not an object' as never), code('FCT_E081'))
    await assert.rejects(async () => User.create({ name: 'x', email: 'x@y', role: 'admin' } as never), code('FCT_E082'))
  })

  it('a duplicate email becomes a 422 with email in the error list', async () => {
    await User.create({ name: 'ann', email: 'dup@example.test' })
    await assert.rejects(
      () => User.create({ name: 'ann2', email: 'dup@example.test' }),
      (error: unknown) => {
        assert.ok(code('FCT_E083')(error), `got ${String(error)}`)
        const problem = (error as { toProblem(): { status: number; errors?: readonly { pointer: string }[] } }).toProblem()
        assert.equal(problem.status, 422)
        assert.deepEqual(problem.errors?.map((issue) => issue.pointer), ['#/body/email'])
        return true
      },
    )
    // A foreign key to a missing user is a 422 too.
    await assert.rejects(
      () => Post.create({ userId: 424242, title: 'orphan' }),
      (error: unknown) => code('FCT_E084')(error) && (error as { toProblem(): { status: number } }).toProblem().status === 422,
    )
  })

  it('factories make and create models with unique sequences', async () => {
    const users = defineFactory(User, ({ sequence }) => ({ name: `user ${sequence}`, email: `user${sequence}@example.test` }))
    const admins = users.state({ isAdmin: true })
    const made = users.make()
    assert.equal(made.$exists, false)
    const created = await users.createMany(3)
    assert.equal(new Set(created.map((user) => user.email)).size, 3)
    assert.equal((await admins.create()).isAdmin, true)
    assert.equal(await User.query().count(), 4)
  })

  it('schema diff after adding a column writes one migration that adds it', async () => {
    const db = engine.db()
    assert.deepEqual(await diffSchema(db, [...MODELS]), { createTables: [], addColumns: [], unknownColumns: [] }, 'models match the migrated schema')
    const { Model, col } = await import('../src/index.ts')
    // The same users model with one new column.
    const Wider = Model.define('users', {
      id: col.increments(),
      name: col.string(80),
      email: col.string().unique(),
      isAdmin: col.boolean().default(false),
      active: col.boolean().default(true),
      createdAt: col.timestamp().autoCreate(),
      updatedAt: col.timestamp().autoUpdate(),
      slug: col.string(80).nullable(),
    })
    const diff = await diffSchema(db, [Wider])
    assert.equal(diff.createTables.length, 0)
    assert.deepEqual(diff.addColumns.map((entry) => [entry.table, entry.columns.map((column) => column.name)]), [['users', ['slug']]])
    const source = renderMigration(diff)
    assert.equal((source.match(/addColumn/g) ?? []).length, 1)
    await createMigrator({ database: db, migrations: { '0003_slug': await loadMigration(source) } }).migrate()
    assert.ok((await db.schema.columns('users')).some((column) => column.name === 'slug'))
    assert.deepEqual((await diffSchema(db, [Wider])).addColumns, [], 'running it closes the diff')
  })

  it('toJSON serializes attributes and loaded relations', async () => {
    const ann = await User.create({ name: 'ann', email: 'ann@example.test' })
    await ann.related('posts').create({ title: 'p1', publishedOn: Temporal.PlainDate.from('2026-11-04') })
    const json = (await User.query().with('posts').firstOrFail()).toJSON() as { name: string; createdAt: string; posts: { publishedOn: string }[] }
    assert.equal(json.name, 'ann')
    assert.equal(typeof json.createdAt, 'string')
    assert.equal(json.posts[0]!.publishedOn, '2026-11-04')
    assert.equal(JSON.parse(JSON.stringify(json)).posts.length, 1)
  })
})

it('uuidv7() is monotonic within one millisecond and RFC 9562 shaped (#31)', async () => {
  const { uuidv7 } = await import('../src/uuid.ts')
  const ids = Array.from({ length: 20_000 }, () => uuidv7())
  for (let index = 1; index < ids.length; index++) assert.ok(ids[index - 1]! < ids[index]!, `out of order at ${index}`)
  for (const id of ids.slice(0, 100)) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const ms = Number.parseInt(ids[0]!.replace('-', '').slice(0, 12), 16)
  assert.ok(Math.abs(ms - Date.now()) < 5000, 'the first 48 bits are the Unix time in ms')
})
