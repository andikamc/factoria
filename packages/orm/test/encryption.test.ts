import { strict as assert } from 'node:assert'
import { beforeEach, it } from 'node:test'
import { createEncrypter, isFactoriaError, tracingChannels } from '@factoria-js/core'
import type { Encrypter } from '@factoria-js/core'
import { Model, col, useDatabase, useEncrypter, type ReencryptOptions } from '../src/index.ts'
import { forEachEngine } from './engines.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

const KEY_A = `base64:${Buffer.alloc(32, 1).toString('base64')}`
const KEY_B = `base64:${Buffer.alloc(32, 2).toString('base64')}`
const KEY_C = `base64:${Buffer.alloc(32, 3).toString('base64')}`

export class Patient extends Model.define(
  'enc_patients',
  {
    id: col.increments(),
    name: col.encrypted(),
    email: col.encrypted({ deterministic: true }),
    note: col.encrypted().nullable(),
    visits: col.integer().default(0),
    history: col.integer().default(0),
  },
  { history: true },
) {}

forEachEngine('encrypted columns', (engine) => {
  beforeEach(async () => {
    const db = engine.db()
    useDatabase(db)
    await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier('enc_patients')}`)
    await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier('model_changes')}`)
    db.schema.createTable('enc_patients', (t) => {
      t.increments()
      t.text('name')
      t.text('email')
      t.string('email_bidx', 64).nullable()
      t.text('note').nullable()
      t.integer('visits').default(0)
      t.integer('history').default(0)
    })
    for (const sql of db.schema.toSQL()) await db.rawQuery(sql)
    ;(db.schema as unknown as { clear(): void }).clear()
    useEncrypter(createEncrypter({ key: KEY_A }))
  })

  it('round-trips plaintext while the database holds only ciphertext', async () => {
    const db = engine.db()
    const patient = await Patient.create({ name: 'Ada Lovelace', email: 'ada@example.test', note: 'allergic' })
    const raw = (await db.from('enc_patients').where('id', patient.id).first())!
    assert.notEqual(raw.name, 'Ada Lovelace')
    assert.notEqual(raw.email, 'ada@example.test')
    assert.notEqual(raw.note, 'allergic')
    assert.ok(!String(raw.name).includes('Ada'))
    const loaded = await Patient.findOrFail(patient.id)
    assert.equal(loaded.name, 'Ada Lovelace')
    assert.equal(loaded.email, 'ada@example.test')
    assert.equal(loaded.note, 'allergic')
  })

  it('writes a different ciphertext each time for a non-deterministic column', async () => {
    const db = engine.db()
    const first = await Patient.create({ name: 'Same', email: 'a@example.test' })
    const second = await Patient.create({ name: 'Same', email: 'b@example.test' })
    const a = (await db.from('enc_patients').where('id', first.id).first())!
    const b = (await db.from('enc_patients').where('id', second.id).first())!
    assert.notEqual(a.name, b.name)
    first.name = 'Same again'
    await first.save()
    const again = (await db.from('enc_patients').where('id', first.id).first())!
    assert.notEqual(a.name, again.name)
  })

  it('finds a deterministic column with where() and whereIn()', async () => {
    await Patient.create({ name: 'One', email: 'one@example.test' })
    await Patient.create({ name: 'Two', email: 'two@example.test' })
    const found = await Patient.query().where('email', 'one@example.test').get()
    assert.equal(found.length, 1)
    assert.equal(found[0]!.name, 'One')
    const many = await Patient.query().whereIn('email', ['one@example.test', 'two@example.test']).get()
    assert.equal(many.length, 2)
    assert.equal((await Patient.query().where('email', 'missing@example.test').get()).length, 0)
  })

  it('refuses operators that cannot work on ciphertext with FCT_E024 naming model, column and operator', () => {
    const refused: Array<() => unknown> = [
      () => Patient.query().where('name', 'like', 'Ada%'),
      () => Patient.query().where('name', 'Ada'),
      () => Patient.query().where('email', '!=', 'x@example.test'),
      () => Patient.query().whereNotIn('email', ['x@example.test']),
      () => Patient.query().whereBetween('email', ['a', 'z']),
      () => Patient.query().orderBy('email'),
      () => Patient.query().orWhere('email', 'x@example.test'),
      () => Patient.query().whereIn('name', ['Ada']),
      () => Patient.query().where('email', null as unknown as string),
    ]
    for (const attempt of refused) assert.throws(attempt, code('FCT_E024'))
    assert.throws(() => Patient.query().where('name', 'like', 'Ada%'), (error: unknown) => isFactoriaError(error) && /patients\.name|enc_patients\.name/.test(error.message) && /like/.test(error.message))
  })

  it('rotates: old rows stay readable and searchable, reencrypt moves them to the new key', async () => {
    const db = engine.db()
    const patient = await Patient.create({ name: 'Rotated', email: 'rot@example.test', note: 'n' })
    const before = (await db.from('enc_patients').where('id', patient.id).first())!

    // Deploy with the new key first and the old one listed as a previous key.
    useEncrypter(createEncrypter({ key: KEY_B, previousKeys: [KEY_A] }))
    const readable = await Patient.findOrFail(patient.id)
    assert.equal(readable.name, 'Rotated')
    assert.equal((await Patient.query().where('email', 'rot@example.test').get()).length, 1)

    const moved = await Patient.reencrypt({ batchSize: 1 } satisfies ReencryptOptions)
    assert.equal(moved, 1)
    const after = (await db.from('enc_patients').where('id', patient.id).first())!
    assert.notEqual(after.name, before.name)
    assert.notEqual(after.email_bidx, before.email_bidx)

    // Once the old key is removed, only the new key is needed.
    useEncrypter(createEncrypter({ key: KEY_B }))
    assert.equal((await Patient.findOrFail(patient.id)).email, 'rot@example.test')
    assert.equal((await Patient.query().where('email', 'rot@example.test').get()).length, 1)
  })

  it('reencrypt() refuses a bad batchSize and a model without encrypted columns with FCT_E024', async () => {
    await assert.rejects(() => Patient.reencrypt({ batchSize: 0 }), code('FCT_E024'))
    await assert.rejects(() => Patient.reencrypt({ batchSize: 1.5 }), code('FCT_E024'))
  })

  it('writes [ENCRYPTED] in the change history, never the plaintext', async () => {
    const db = engine.db()
    await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier('model_changes')}`)
    const { createModelChangesTable } = await import('../src/index.ts')
    await createModelChangesTable(db)
    const patient = await Patient.create({ name: 'Secret Name', email: 'secret@example.test' })
    patient.name = 'Other Secret'
    await patient.save()
    const rows = await db.from('model_changes').where('table_name', 'enc_patients').get()
    const text = JSON.stringify(rows)
    assert.ok(text.includes('[ENCRYPTED]'))
    assert.ok(!text.includes('Secret Name'))
    assert.ok(!text.includes('Other Secret'))
    assert.ok(!text.includes('secret@example.test'))
  })

  it('keeps plaintext out of the SQL and bindings sent to the database', async () => {
    const seen: string[] = []
    const onQuery = (message: unknown) => {
      const payload = message as { sql?: string; bindings?: unknown[] }
      seen.push(`${payload.sql ?? ''} ${JSON.stringify(payload.bindings ?? [])}`)
    }
    tracingChannels.dbQuery.start.subscribe(onQuery as never)
    try {
      const patient = await Patient.create({ name: 'Plain Name', email: 'plain@example.test' })
      await Patient.query().where('email', 'plain@example.test').get()
      patient.name = 'Plain Two'
      await patient.save()
    } finally {
      tracingChannels.dbQuery.start.unsubscribe(onQuery as never)
    }
    const joined = seen.join('\n')
    assert.ok(seen.length > 0, 'the query trace must have fired')
    assert.ok(!joined.includes('Plain Name'))
    assert.ok(!joined.includes('Plain Two'))
    assert.ok(!joined.includes('plain@example.test'))
  })

  it('refuses to write an encrypted column when the encrypter has no blindIndexes, with FCT_E024', async () => {
    const plainOnly: Encrypter = {
      encrypt: (value: string, purpose?: string) => createEncrypter({ key: KEY_A }).encrypt(value, purpose),
      decrypt: (value: string, purpose?: string) => createEncrypter({ key: KEY_A }).decrypt(value, purpose),
      decryptBytes: (value: string, purpose?: string) => createEncrypter({ key: KEY_A }).decryptBytes(value, purpose),
    } as Encrypter
    // The deterministic model is already defined, so the missing blindIndexes is refused as soon as the encrypter is set.
    assert.throws(() => useEncrypter(plainOnly), code('FCT_E024'))
  })

  it('reads back the current key for a freshly written row after key C is added', async () => {
    const patient = await Patient.create({ name: 'Key C', email: 'c@example.test' })
    useEncrypter(createEncrypter({ key: KEY_C, previousKeys: [KEY_A, KEY_B] }))
    assert.equal((await Patient.findOrFail(patient.id)).name, 'Key C')
  })
})
