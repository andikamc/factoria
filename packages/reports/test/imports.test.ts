import { strict as assert } from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { useDatabase } from '@factoria-js/orm'
import { schema } from '@factoria-js/validator'
import { createImports, defineImport, parseCsv } from '../src/index.ts'
import { Customer, Product, resetSchema, seed } from './fixtures.ts'

const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

const products = defineImport({
  name: 'products.sqlite',
  target: Product,
  key: ['sku'],
  chunkSize: 3,
  columns: schema.object({ sku: schema.string().min(1), name: schema.string().min(1), price: schema.coerceNumber().int().min(0) }),
})

async function* bulkRows(count: number): AsyncGenerator<Record<string, unknown>> {
  for (let index = 0; index < count; index++) yield { sku: `B${index}`, name: `Bulk ${index}`, price: index % 100 }
}

function csvOf(count: number, from = 0): string {
  let out = 'sku,name,price\n'
  for (let index = from; index < from + count; index++) out += `S${index},Item ${index},${index}\n`
  return out
}

describe('@factoria-js/reports imports [sqlite]', () => {
  let db: DatabaseManager

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    useDatabase(db)
    await resetSchema(db)
    await seed(db)
  })
  afterEach(async () => {
    await db.close()
  })

  it('resumes after a crash mid-commit: committed chunks stay, the rest is written once', async () => {
    let chunks = 0
    const crashing = createImports({
      database: () => db,
      onProgress: () => {
        // The process "dies" after the second chunk committed.
        if (++chunks === 2) throw new Error('worker killed (simulated)')
      },
    })
    const staged = await crashing.stage(products, { csv: csvOf(10) })
    await crashing.validate(staged.id)
    await assert.rejects(() => crashing.commit(staged.id), (error: unknown) => code('FCT_E127')(error) && /resume/.test((error as Error).message))
    const afterCrash = await crashing.find(staged.id)
    assert.equal(afterCrash!.status, 'failed')
    assert.equal(await db.from('products').count(), 6, 'two chunks of 3 committed before the crash')

    // A fresh process (new instance, no shared state) resumes the batch.
    const resumed = createImports({ database: () => db })
    resumed.register(products)
    const done = await resumed.commit(staged.id)
    assert.deepEqual([done.status, done.committed, done.total], ['committed', 10, 10])
    assert.equal(await db.from('products').count(), 10)
    assert.equal(await db.from('import_row_changes').where('batch_id', staged.id).count(), 10, 'one change per row: nothing written twice')
  })

  it('a bad row in a chunk rejects only that row (insert mode refuses existing keys)', async () => {
    await db.from('products').insert({ sku: 'S1', name: 'Existing', price: 1 })
    const insertOnly = defineImport({ ...products, name: 'products.insert', mode: 'insert' })
    const imports = createImports({ database: () => db })
    const batch = await imports.run(insertOnly, { csv: csvOf(3) })
    assert.deepEqual([batch.committed, batch.rejected], [2, 1])
    const [rejected] = await Array.fromAsync(imports.rejectedRows(batch.id))
    assert.equal(rejected!.line, 3, 'physical file line: the header is line 1')
    assert.match(rejected!.errors[0]!.message, /already exists/)
    assert.equal((await db.from('products').where('sku', 'S1').firstOrFail()).name, 'Existing')
  })

  it('rollback of a soft-deleting model soft-deletes created rows and restores updated ones', async () => {
    const customers = defineImport({
      name: 'customers',
      target: Customer,
      key: ['code'],
      columns: schema.object({ code: schema.string(), name: schema.string(), tenantId: schema.coerceNumber().int() }),
    })
    const imports = createImports({ database: () => db })
    const batch = await imports.run(customers, { ndjson: '{"code":"C1","name":"Ann B.","tenantId":"1"}\n\n{"code":"C9","name":"New","tenantId":1}\n' })
    assert.equal(batch.committed, 2)
    assert.equal((await Customer.query().where('code', 'C1').firstOrFail()).name, 'Ann B.')
    assert.deepEqual(await imports.rollback(batch.id), { restored: 1, deleted: 1 })
    assert.equal((await Customer.query().where('code', 'C1').firstOrFail()).name, 'Ann')
    assert.equal(await Customer.query().where('code', 'C9').first(), undefined, 'created row is soft-deleted')
    assert.ok((await Customer.query().withTrashed().where('code', 'C9').firstOrFail()).deletedAt instanceof Temporal.Instant)
  })

  it('a malformed source fails the batch with FCT_E127', async () => {
    const imports = createImports({ database: () => db })
    await assert.rejects(() => imports.stage(products, { csv: 'sku,name,price\nA,"unclosed,1\n' }), code('FCT_E127'))
    await assert.rejects(() => imports.stage(products, { ndjson: '{"sku":"A"}\nnot json\n' }), (error: unknown) => code('FCT_E127')(error) && /line 2/.test((error as Error).message))
  })

  it('CSV parsing streams across chunk boundaries (quotes, escaped quotes, CRLF, BOM)', async () => {
    const text = '\uFEFFa,b\r\n"x, ""y""",2\r\n"multi\nline",3\r\n'
    const encoder = new TextEncoder()
    // Feed it one byte at a time, so every boundary case happens.
    const bytes = encoder.encode(text)
    async function* byteByByte() {
      for (const byte of bytes) yield new Uint8Array([byte])
    }
    assert.deepEqual(await Array.fromAsync(parseCsv(byteByByte())), [['a', 'b'], ['x, "y"', '2'], ['multi\nline', '3']])
  })

  it('stages a large source in constant memory (50 000 rows through an async iterable)', async () => {
    const imports = createImports({ database: () => db })
    const batch = await imports.stage({ ...products, name: 'products.bulk', chunkSize: 1000 }, { rows: bulkRows(50_000) })
    assert.equal(batch.total, 50_000)
    const committed = await imports.commit(batch.id)
    assert.equal(committed.committed, 50_000)
    assert.equal(await db.from('products').count(), 50_000)
  })
})
