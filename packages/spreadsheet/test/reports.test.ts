import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from '@factoria-js/support/fs'
import { stat } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager, Row } from '@factoria-js/database'
import { useDatabase } from '@factoria-js/orm'
import { createQueue } from '@factoria-js/queue'
import { createExports, createImports, defineExport, defineImport } from '@factoria-js/reports'
import { local } from '@factoria-js/storage'
import type { LocalDisk } from '@factoria-js/storage'
import { schema } from '@factoria-js/validator'
import { createPictureLoader, createWorkbook, readWorkbook, ZipArchive } from '../src/index.ts'
import { xlsxRows, xlsxWriter } from '../src/reports.ts'
import { Product, resetSchema, seed } from '../../reports/test/fixtures.ts'
import { pngBytes } from './helpers.ts'

/** A fetch for the loaders: two real pictures, and a 404 for everything else. */
const photoFetch = async (url: string): Promise<Response> => {
  if (url.endsWith('1.png')) return new Response(pngBytes(40, 40, 0x10))
  if (url.endsWith('2.png')) return new Response(pngBytes(40, 40, 0x20))
  return new Response('nope', { status: 404 })
}

describe('@factoria-js/spreadsheet with @factoria-js/reports', () => {
  let db: DatabaseManager
  let root: string
  let disk: LocalDisk

  beforeEach(async () => {
    db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    useDatabase(db)
    await resetSchema(db)
    await seed(db)
    root = mkdtempSync(join(tmpdir(), 'fct-spreadsheet-reports-'))
    disk = local({ root })
  })
  afterEach(async () => {
    await db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('a tracked export with format: xlsxWriter() streams a workbook to the disk, with labels as headers', async () => {
    const orders = defineExport<{ readonly status: string }>({
      name: 'orders.xlsx',
      params: schema.object({ status: schema.string() }),
      columns: ['id', { key: 'status', label: 'Status' }, { key: 'amount', label: 'Amount' }],
      format: xlsxWriter({ columns: { amount: { style: { numFmt: '#,##0.00' } } } }),
      query: ({ status }, ctx) => ctx.db.from('orders').where('status', status).orderBy('id'),
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(orders, { status: 'paid' }, { user: 7 })
    assert.equal(run.status, 'done', run.error ?? '')
    assert.equal(run.rows, 5)
    assert.match(run.path!, /\.xlsx$/)
    const rows = []
    for await (const row of readWorkbook(join(root, run.path!), { headers: 'raw' })) rows.push(row.values)
    assert.deepEqual(rows, [
      { id: 1, Status: 'paid', Amount: 100 },
      { id: 2, Status: 'paid', Amount: 50 },
      { id: 4, Status: 'paid', Amount: 200 },
      { id: 5, Status: 'paid', Amount: 300 },
      { id: 6, Status: 'paid', Amount: 999 },
    ])
    assert.equal(run.bytes, (await stat(join(root, run.path!))).size)
  })

  it('a multi-sheet tracked export writes each sheet with its own query and columns, read back per sheet', async () => {
    const book = defineExport({
      name: 'book.xlsx',
      params: schema.object({}),
      format: xlsxWriter(),
      sheets: [
        { name: 'Paid', columns: ['id', { key: 'amount', label: 'Amount' }], query: (_params, ctx) => ctx.db.from('orders').where('status', 'paid').orderBy('id') },
        { name: 'Open', columns: ['id'], query: (_params, ctx) => ctx.db.from('orders').where('status', 'open').orderBy('id') },
      ],
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
    const run = await exports.request(book, {}, { user: 9 })
    assert.equal(run.status, 'done', run.error ?? '')
    assert.equal(run.rows, 6)
    const paid = []
    for await (const row of readWorkbook(join(root, run.path!), { sheets: ['Paid'], headers: 'raw' })) paid.push(row.values)
    assert.deepEqual(paid, [
      { id: 1, Amount: 100 },
      { id: 2, Amount: 50 },
      { id: 4, Amount: 200 },
      { id: 5, Amount: 300 },
      { id: 6, Amount: 999 },
    ])
    const open = []
    for await (const row of readWorkbook(join(root, run.path!), { sheets: ['Open'], headers: 'raw' })) open.push(row.values)
    assert.deepEqual(open, [{ id: 3 }])
  })

  it('a 200 000-row xlsx export keeps retained memory flat', async () => {
    const big = defineExport({
      name: 'big.xlsx',
      params: schema.object({}),
      columns: ['n', 'label', 'amount'],
      format: xlsxWriter(),
      query: () => ({
        async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
          for (let n = 0; n < 200_000; n++) yield { n, label: `row number ${n} with some padding text`, amount: n * 1.5 }
        },
      }),
    })
    const { setFlagsFromString } = await import('node:v8')
    const { runInNewContext } = await import('node:vm')
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    const { EventEmitter } = await import('@factoria-js/core')
    const events = new EventEmitter()
    let peak = 0
    events.on('reports.export.progress', () => {
      gc()
      peak = Math.max(peak, process.memoryUsage().heapUsed)
    })
    const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk }, events, progressEvery: 20_000 })
    gc()
    const before = process.memoryUsage().heapUsed
    const run = await exports.request(big, {}, { user: 1 })
    assert.equal(run.status, 'done', run.error ?? '')
    assert.equal(run.rows, 200_000)
    assert.ok(peak - before < 24 * 1024 * 1024, `retained heap grew ${Math.round((peak - before) / 1024 / 1024)} MB`)
  })

  it('a staged import reads an uploaded workbook with xlsxRows(), and refused rows are rejected like CSV', async () => {
    const path = join(root, 'products.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Produk', { columns: [{ key: 'sku', header: 'SKU' }, { key: 'name', header: 'Name' }, { key: 'price', header: 'Price' }] })
    await sheet.addRow({ sku: 'X1', name: 'Kopi', price: 25_000 })
    await sheet.addRow({ sku: 'X2', name: 'Teh', price: 15_000 })
    await sheet.addRow({ sku: '', name: 'No SKU', price: 1 })
    await book.close()

    const products = defineImport({
      name: 'products.xlsx',
      target: Product,
      key: ['sku'],
      columns: schema.object({ sku: schema.string().min(1), name: schema.string().min(1), price: schema.coerceNumber().int().min(0) }),
    })
    const imports = createImports({ database: () => db })
    const batch = await imports.run(products, xlsxRows(path, { headers: 'slug' }))
    assert.deepEqual([batch.committed, batch.rejected], [2, 1])
    const saved = await db.from('products').whereIn('sku', ['X1', 'X2']).orderBy('sku').get()
    assert.deepEqual(saved.map((row) => [row.sku, row.name, Number(row.price)]), [
      ['X1', 'Kopi', 25_000],
      ['X2', 'Teh', 15_000],
    ])
  })

  it('a tracked export with a photo column places pictures, one loader per run, and leaves no spool files', async () => {
    const loaderSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    const bookSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    const seen: unknown[] = []
    let made = 0
    try {
      const photos = defineExport({
        name: 'photos.xlsx',
        params: schema.object({}),
        columns: ['n', { key: 'store', label: 'Toko' }, { key: 'photo', label: 'Foto' }],
        format: xlsxWriter({
          pictures: { spoolDir: bookSpool, maxBytes: 1024 * 1024 },
          columns: {
            photo: {
              width: 11,
              picture: {
                loader: (signal) => {
                  made += 1
                  return createPictureLoader({ fetch: photoFetch, concurrency: 4, spoolDir: loaderSpool, signal })
                },
                text: 'Lihat foto',
                box: { width: 40, height: 40 },
              },
            },
          },
          onPictures: (result) => {
            seen.push(result)
          },
        }),
        query: () => ({
          async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
            yield { n: 1, store: 'A', photo: 'https://cdn.example/1.png' }
            yield { n: 2, store: 'B', photo: 'https://cdn.example/2.png' }
            yield { n: 3, store: 'C', photo: 'https://cdn.example/1.png' }
            yield { n: 4, store: 'D', photo: 'https://cdn.example/bad.png' }
            yield { n: 5, store: 'E', photo: '' }
            yield { n: 6, store: 'F', photo: null }
          },
        }),
      })
      const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
      const run = await exports.request(photos, {}, { user: 1 })
      assert.equal(run.status, 'done', run.error ?? '')
      assert.equal(run.rows, 6)
      assert.deepEqual(seen, [
        {
          requested: 4,
          placed: 3,
          failed: 1,
          skipped: 0,
          distinct: 2,
          bytes: pngBytes(40, 40, 0x10).length + pngBytes(40, 40, 0x20).length,
        },
      ])
      assert.equal(made, 1)
      const archive = await ZipArchive.open(join(root, run.path!))
      try {
        assert.equal(archive.entries.filter((entry) => entry.name.startsWith('xl/media/')).length, 2)
        assert.ok(archive.has('xl/drawings/drawing1.xml'))
        const sheetXml = await archive.text('xl/worksheets/sheet1.xml')
        assert.ok(sheetXml.includes('HYPERLINK("https://cdn.example/bad.png","Lihat foto")'))
        assert.ok(sheetXml.includes('ht="36"'))
      } finally {
        await archive.close()
      }
      assert.deepEqual(readdirSync(loaderSpool), [])
      assert.deepEqual(readdirSync(bookSpool), [])
      const rows = []
      for await (const row of readWorkbook(join(root, run.path!), { headers: 'raw' })) rows.push(row.values)
      assert.deepEqual(rows.map((row) => (row as Readonly<Record<string, unknown>>).Toko), ['A', 'B', 'C', 'D', 'E', 'F'])
    } finally {
      rmSync(loaderSpool, { recursive: true, force: true })
      rmSync(bookSpool, { recursive: true, force: true })
    }
  })

  it('a second run of the same export makes its own loader, and both runs are done', async () => {
    const loaderSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    const bookSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    const seen: unknown[] = []
    let made = 0
    try {
      const photos = defineExport({
        name: 'photos-twice.xlsx',
        params: schema.object({}),
        columns: ['n', { key: 'photo', label: 'Foto' }],
        format: xlsxWriter({
          pictures: { spoolDir: bookSpool, maxBytes: 1024 * 1024 },
          columns: {
            photo: {
              picture: {
                loader: (signal) => {
                  made += 1
                  return createPictureLoader({ fetch: photoFetch, concurrency: 2, spoolDir: loaderSpool, signal })
                },
              },
            },
          },
          onPictures: (result) => {
            seen.push(result)
          },
        }),
        query: () => ({
          async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
            yield { n: 1, photo: 'https://cdn.example/1.png' }
            yield { n: 2, photo: 'https://cdn.example/2.png' }
          },
        }),
      })
      const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
      const first = await exports.request(photos, {}, { user: 1 })
      const second = await exports.request(photos, {}, { user: 1 })
      assert.equal(first.status, 'done', first.error ?? '')
      assert.equal(second.status, 'done', second.error ?? '')
      assert.equal(made, 2)
      assert.equal(seen.length, 2)
      assert.deepEqual(readdirSync(loaderSpool), [])
      assert.deepEqual(readdirSync(bookSpool), [])
    } finally {
      rmSync(loaderSpool, { recursive: true, force: true })
      rmSync(bookSpool, { recursive: true, force: true })
    }
  })

  it('a run that fails closes its loader and leaves no spool files', async () => {
    const loaderSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    const bookSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    const seen: unknown[] = []
    let made = 0
    try {
      const photos = defineExport({
        name: 'photos-fail.xlsx',
        params: schema.object({}),
        columns: ['n', { key: 'photo', label: 'Foto' }],
        format: xlsxWriter({
          pictures: { spoolDir: bookSpool, maxBytes: 1024 * 1024 },
          columns: {
            photo: {
              picture: {
                loader: (signal) => {
                  made += 1
                  return createPictureLoader({ fetch: photoFetch, concurrency: 2, spoolDir: loaderSpool, signal })
                },
              },
            },
          },
          onPictures: (result) => {
            seen.push(result)
          },
        }),
        query: () => ({
          async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
            yield { n: 1, photo: 'https://cdn.example/1.png' }
            yield { n: 2, photo: 'https://cdn.example/2.png' }
            throw new Error('source failed')
          },
        }),
      })
      const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
      const run = await exports.request(photos, {}, { user: 1 })
      assert.equal(run.status, 'failed')
      assert.equal(made, 1)
      assert.deepEqual(readdirSync(loaderSpool), [])
      assert.deepEqual(readdirSync(bookSpool), [])
      assert.deepEqual(seen, [])
    } finally {
      rmSync(loaderSpool, { recursive: true, force: true })
      rmSync(bookSpool, { recursive: true, force: true })
    }
  })

  it('a loader factory that throws fails the run cleanly and leaves no spool files', async () => {
    const loaderSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    const bookSpool = mkdtempSync(join(tmpdir(), 'fct-spool-'))
    try {
      const photos = defineExport({
        name: 'photos-throws.xlsx',
        params: schema.object({}),
        columns: ['n', { key: 'photo', label: 'Foto' }],
        format: xlsxWriter({
          pictures: { spoolDir: bookSpool, maxBytes: 1024 * 1024 },
          columns: {
            photo: {
              picture: {
                loader: () => {
                  throw new Error('no loader')
                },
              },
            },
          },
        }),
        query: () => ({
          async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
            yield { n: 1, photo: 'https://cdn.example/1.png' }
          },
        }),
      })
      const exports = createExports({ database: () => db, queue: createQueue({ driver: 'sync' }), disks: { local: disk } })
      const run = await exports.request(photos, {}, { user: 1 })
      assert.equal(run.status, 'failed')
      assert.deepEqual(readdirSync(loaderSpool), [])
      assert.deepEqual(readdirSync(bookSpool), [])
    } finally {
      rmSync(loaderSpool, { recursive: true, force: true })
      rmSync(bookSpool, { recursive: true, force: true })
    }
  })
})
