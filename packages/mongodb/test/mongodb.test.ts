import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { defineDocument, field, createMongoManager } from '../src/index.ts'
import type { MongoManager } from '../src/index.ts'
import { startMongo } from './engine.ts'
import type { MongoEngine } from './engine.ts'

const Users = defineDocument('users', {
  email: field.string().unique(),
  name: field.string(),
  age: field.int().optional(),
  tags: field.array(field.string()),
  createdAt: field.date().autoCreate(),
})

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected

let engine: MongoEngine | undefined
let skip: string | undefined
let manager: MongoManager

const users = () => manager.model(Users)

describe('@factoria-js/mongodb', async () => {
  before(async () => {
    const result = await startMongo()
    if ('skip' in result) {
      skip = result.skip
      return
    }
    engine = result.engine
    manager = createMongoManager({ url: engine.url, database: 'factoria_test' })
    await manager.connect()
  })

  after(async () => {
    await manager?.close()
    await engine?.stop()
  })

  it('creates, finds and updates documents', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    await model.syncIndexes()
    const created = await model.create({ email: 'a@example.test', name: 'Ann', tags: ['x'] })
    assert.match(created.id, /^[0-9a-f]{24}$/)
    assert.ok(created.createdAt instanceof Date)
    assert.equal((await model.find(created.id))?.name, 'Ann')
    const updated = await model.update(created.id, { name: 'Anna', age: 31 })
    assert.equal(updated.name, 'Anna')
    assert.equal(updated.age, 31)
    assert.equal(await model.delete(created.id), true)
    assert.equal(await model.find(created.id), null)
    await assert.rejects(() => model.findOrFail(created.id), code('FCT_E073'))
  })

  it('rejects unknown fields and wrong types', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    await assert.rejects(() => model.create({ email: 'b@example.test', name: 'B', tags: [], admin: true } as never), code('FCT_E083'))
    await assert.rejects(() => model.create({ email: 'b@example.test', name: 5, tags: [] } as never), code('FCT_E083'))
  })

  it('runs typed queries with pagination totals', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    for (let i = 0; i < 7; i++) await model.create({ email: `p${i}@example.test`, name: `P${i}`, age: 20 + i, tags: ['p'] })
    const older = await model.query().where('age', '>', 24).orderBy('age', 'desc').get()
    assert.deepEqual(older.map((u) => u.age), [26, 25])
    const page = await model.query().where('tags', 'p').orderBy('age').paginate(2, 3)
    assert.equal(page.total, 7)
    assert.equal(page.lastPage, 3)
    assert.deepEqual(page.data.map((u) => u.age), [23, 24, 25])
    assert.equal(await model.query().where('age', 'in', [20, 21]).count(), 2)
    assert.equal((await model.query().limit(2).get()).length, 2)
    assert.equal(await model.query().where('age', '>=', 25).update({ name: 'Old' }), 2)
    assert.equal(await model.query().where('name', 'Old').delete(), 2)
  })

  it('maps unique violations to FCT_E083 with a body pointer', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    await model.create({ email: 'dup@example.test', name: 'D', tags: [] })
    await assert.rejects(
      () => model.create({ email: 'dup@example.test', name: 'D2', tags: [] }),
      (error: unknown) => {
        assert.ok(code('FCT_E083')(error))
        const problem = (error as { toProblem(): { status: number; errors?: readonly { pointer: string }[] } }).toProblem()
        assert.equal(problem.status, 422)
        assert.deepEqual(problem.errors?.map((issue) => issue.pointer), ['#/body/email'])
        return true
      },
    )
  })

  it('commits and rolls back transactions', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    await manager.transaction(async (session) => {
      await model.create({ email: 'tx1@example.test', name: 'T', tags: [] }, { session })
    })
    assert.equal(await model.query().where('email', 'tx1@example.test').count(), 1)
    await assert.rejects(
      () =>
        manager.transaction(async (session) => {
          await model.create({ email: 'tx2@example.test', name: 'T', tags: [] }, { session })
          throw new Error('boom')
        }),
      /boom/,
    )
    assert.equal(await model.query().where('email', 'tx2@example.test').count(), 0)
  })

  it('refuses operator injection', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    await assert.rejects(async () => model.query().where('email', { $ne: null } as never), code('FCT_E083'))
    await assert.rejects(async () => model.query().where('$where' as never, 'x' as never), code('FCT_E070'))
    await assert.rejects(async () => model.query().where('email.x' as never, 'x' as never), code('FCT_E070'))
    await assert.rejects(() => model.create({ email: 'i@example.test', name: 'I', tags: [], '$set': 1 } as never), code('FCT_E070'))
    await assert.rejects(() => model.update('0'.repeat(24), { 'name.x': 'a' } as never), code('FCT_E070'))
    await assert.rejects(() => model.create({ email: { $gt: '' }, name: 'I', tags: [] } as never), code('FCT_E083'))
  })

  it('refuses inherited names as operators', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    for (const operator of ['constructor', '__proto__', 'toString']) {
      assert.throws(() => model.query().where('email', operator as never, 'x' as never), code('FCT_E070'), operator)
    }
  })

  it('syncIndexes is idempotent', async (t) => {
    if (skip !== undefined) return t.skip(skip)
    const model = users()
    assert.deepEqual(await model.syncIndexes(), await model.syncIndexes())
  })
})
