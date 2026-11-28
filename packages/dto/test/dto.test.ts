import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { createTestApp } from '@factoria-js/testing'
import { schema } from '@factoria-js/validator'
import { defineData, isDataClass, toTypeScript } from '../src/index.ts'
import type { DataOf } from '../src/index.ts'

const AddressData = defineData('Address', { city: schema.string(), zip: schema.string().optional() })

const UserData = defineData(
  'User',
  {
    id: schema.number().int().optional(),
    email: schema.string().email(),
    fullName: schema.string().min(1),
    password: schema.string().optional(),
    address: AddressData,
    tags: schema.array(schema.string()).default(() => []),
  },
  { mapInput: 'snake_case', hidden: ['password'] },
)

/** Fails tsc when the inferred value type is wrong. */
type User = DataOf<typeof UserData>
const typed: User = { email: 'a@b.co', fullName: 'Ana', address: { city: 'Bandung' }, tags: [] }
// @ts-expect-error fullName is required
const missing: User = { email: 'a@b.co', address: { city: 'Bandung' }, tags: [] }
void typed
void missing

const failsWith = (fn: () => unknown, pointers: readonly string[]) =>
  assert.throws(fn, (error: { code?: string; issues?: { pointer: string }[] }) => {
    assert.equal(error.code, 'FCT_E042')
    assert.deepEqual(error.issues?.map((issue) => issue.pointer), pointers)
    return true
  })

describe('defineData', () => {
  it('validates, maps snake_case input and returns a frozen value', () => {
    const user = UserData.from({ email: 'ana@example.com', full_name: 'Ana', address: { city: 'Bandung' } })
    assert.deepEqual({ ...user }, { email: 'ana@example.com', fullName: 'Ana', address: { city: 'Bandung' }, tags: [] })
    assert.ok(Object.isFrozen(user))
    assert.equal(UserData.from({ email: 'a@b.co', fullName: 'Ana', address: { city: 'X' } }).fullName, 'Ana', 'camelCase input also works')
  })

  it('reports every issue as FCT_E042 with nested pointers', () => {
    failsWith(() => UserData.from({ email: 'nope', address: { city: 3 } }), ['#/email', '#/fullName', '#/address/city'])
    failsWith(() => UserData.from('text'), ['#'])
  })

  it('safeFrom returns the issues instead of throwing', () => {
    const result = UserData.safeFrom({ email: 'x' })
    assert.equal(result.ok, false)
    if (!result.ok) assert.ok(result.issues.some((issue) => issue.pointer === '#/email'))
  })

  it('collection prefixes pointers with the index', () => {
    failsWith(() => AddressData.collection([{ city: 'A' }, { city: 1 }]), ['#/1/city'])
    assert.equal(AddressData.collection([{ city: 'A' }]).length, 1)
  })

  it('toJSON drops hidden fields and serializes nested data, dates and Temporal values', () => {
    const user = UserData.from({ email: 'a@b.co', fullName: 'Ana', password: 'secret', address: { city: 'X' } })
    assert.equal(user.password, 'secret', 'hidden fields stay on the value')
    assert.deepEqual(UserData.toJSON(user), { email: 'a@b.co', fullName: 'Ana', address: { city: 'X' }, tags: [] })
    const Event = defineData('Event', { at: schema.unknown(), day: schema.unknown() })
    const json = Event.toJSON(Event.from({ at: new Date('2026-01-02T03:04:05.000Z'), day: Temporal.PlainDate.from('2026-11-10') }))
    assert.deepEqual(json, { at: '2026-01-02T03:04:05.000Z', day: '2026-11-10' })
  })

  it('partial() makes every field optional for PATCH bodies', () => {
    const Patch = UserData.partial()
    assert.equal(Patch.name, 'PartialUser')
    assert.deepEqual({ ...Patch.from({ full_name: 'Bo' }) }, { fullName: 'Bo' })
    failsWith(() => Patch.from({ email: 'nope' }), ['#/email'])
  })

  it('refuses bad definitions', () => {
    assert.throws(() => defineData('bad name', {}), /valid identifier/)
    assert.throws(() => defineData('X', { a: 'string' as never }), /not a Standard Schema/)
    assert.throws(() => defineData('X', { a: schema.string() }, { hidden: ['b' as never] }), /hidden field "b"/)
    assert.throws(() => defineData('X', { a: schema.string() }, { mapInput: { b: 'c' } }), /mapInput names "b"/)
    assert.throws(() => defineData('X', { constructor: schema.string() }), /reserved/)
    assert.equal(isDataClass(UserData), true)
    assert.equal(isDataClass(schema.string()), false)
  })
})

/** A fresh in-memory database bound to the ORM for one test. */
async function withDb(run: () => Promise<void>): Promise<void> {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'm', connections: { m: sqlite({ file: ':memory:' }) } }))
  useDatabase(db)
  await db.rawQuery('create table authors (id integer primary key autoincrement, full_name text, password text)')
  await db.rawQuery('create table books (id integer primary key autoincrement, author_id integer, title text)')
  try {
    await run()
  } finally {
    await db.close()
  }
}

describe('from(ORM model)', () => {
  class Author extends Model.define('authors', { id: col.increments(), fullName: col.string(), password: col.string() }) {
    books = this.hasMany(() => Book, { foreignKey: 'authorId' })
  }
  class Book extends Model.define('books', { id: col.increments(), authorId: col.integer(), title: col.string() }) {}

  const BookData = defineData('Book', { title: schema.string() })
  const AuthorData = defineData('Author', { id: schema.number(), fullName: schema.string(), password: schema.string() }, { hidden: ['password'] })
  const AuthorWithBooks = defineData('AuthorWithBooks', { fullName: schema.string(), books: schema.array(BookData) })

  it('reads the declared attributes of a model instance and hides the password', async () => {
    await withDb(async () => {
      await Author.create({ fullName: 'Ana', password: 'hash' })
      const author = await Author.query().firstOrFail()
      const value = AuthorData.from(author)
      assert.deepEqual(AuthorData.toJSON(value), { id: 1, fullName: 'Ana' })
    })
  })

  it('turns an unloaded relation into an FCT_E042 issue, not a raw FCT_E080', async () => {
    await withDb(async () => {
      await Author.create({ fullName: 'Ana', password: 'hash' })
      const author = await Author.query().firstOrFail()
      assert.throws(
        () => AuthorWithBooks.from(author),
        (error: { code?: string; issues?: { pointer: string; detail: string }[] }) => {
          assert.equal(error.code, 'FCT_E042')
          assert.equal(error.issues?.[0]?.pointer, '#/books')
          assert.match(error.issues?.[0]?.detail ?? '', /Could not read books/)
          return true
        },
      )
    })
  })

  it('maps a loaded relation as nested data', async () => {
    await withDb(async () => {
      const created = await Author.create({ fullName: 'Ana', password: 'hash' })
      await Book.create({ authorId: created.id, title: 'Laskar Pelangi' })
      const author = await Author.query().with('books').firstOrFail()
      assert.deepEqual(AuthorWithBooks.toJSON(AuthorWithBooks.from(author)), { fullName: 'Ana', books: [{ title: 'Laskar Pelangi' }] })
    })
  })
})

describe('as a route schema', () => {
  it('types ctx.body and answers 422 with body pointers', async () => {
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.post('/users', { body: UserData }, ({ body, response }) => {
          // Type test: body is the data value, so fullName is a string (fails tsc otherwise).
          const name: string = body.fullName
          return response.created({ ...UserData.toJSON(body), name })
        })
      },
    })
    ;(await test.http.post('/users', { json: { email: 'a@b.co', full_name: 'Ana', password: 'x', address: { city: 'X' } } }))
      .assertStatus(201)
      .assertJson({ fullName: 'Ana', name: 'Ana' })
    const bad = await test.http.post('/users', { json: { email: 'nope', address: {} } })
    bad.assertProblem(422, 'FCT_E042')
    const pointers = (bad.json<{ errors: { pointer: string }[] }>().errors ?? []).map((issue) => issue.pointer)
    assert.deepEqual(pointers, ['#/body/email', '#/body/fullName', '#/body/address/city'])
  })
})

describe('toTypeScript', () => {
  it('emits interfaces for nested data, hidden fields left out', () => {
    const Role = defineData('Role', { name: schema.enum(['admin', 'editor']), level: schema.number().nullable() })
    const Member = defineData('Member', { name: schema.string(), nick: schema.string().optional(), roles: schema.array(Role), secret: schema.string() }, { hidden: ['secret'] })
    assert.equal(
      toTypeScript(Member),
      'export interface Role {\n  name: "admin" | "editor"\n  level: number | null\n}\n\n' +
        'export interface Member {\n  name: string\n  nick?: string\n  roles: Role[]\n}\n',
    )
  })
})
