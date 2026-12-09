import assert from 'node:assert/strict'
import { mkdir } from '@factoria-js/support/fs/promises'
import { dirname } from 'node:path'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, readWorkbook } from '../src/index.ts'
import type { ReadOptions, SheetRow } from '../src/index.ts'
import { DEFAULT_LIMITS, ZipArchive } from '../src/zip/reader.ts'
import { cleanup, pngBytes, tempFile } from './helpers.ts'

after(cleanup)

const columns = [
  { key: 'store', header: 'Toko' },
  { key: 'photo', header: 'Foto', width: 11 },
]

const STORES = Array.from({ length: 30 }, (_, index) => `S${index}`)

/** A workbook with a header row and 30 rows, each holding its own picture, link and text. */
const writePicturesWorkbook = async (): Promise<{ readonly path: string; readonly placed: number }> => {
  const spoolDir = `${dirname(tempFile('spool'))}/spool`
  await mkdir(spoolDir, { recursive: true })
  const path = tempFile('pictures.xlsx')
  const book = createWorkbook(path, { pictures: { spoolDir, maxBytes: 1024 * 1024 } })
  const sheet = book.addWorksheet('Kunjungan', { columns })
  for (const [index, store] of STORES.entries()) {
    await sheet.addRow({ store, photo: { picture: { bytes: pngBytes(20, 20, index) }, link: `https://cdn.example/${index}.png`, text: 'Lihat foto' } })
  }
  const result = await book.close()
  return { path, placed: result.pictures?.placed ?? 0 }
}

const rowsOf = async (path: string, options?: ReadOptions): Promise<SheetRow[]> => {
  const rows: SheetRow[] = []
  for await (const row of readWorkbook(path, options)) rows.push(row)
  return rows
}

describe('readWorkbook on a workbook with pictures', () => {
  it('reads the rows of every picture row in order', async () => {
    const { path, placed } = await writePicturesWorkbook()
    assert.equal(placed, 30)
    const rows = await rowsOf(path)
    assert.equal(rows.length, 31)
    assert.deepEqual(
      rows.slice(1).map((row) => (row.values as readonly unknown[])[0]),
      STORES,
    )
  })

  it('opens no media, drawing or sheet-relationship entry while reading rows (SPR-P22)', async (t) => {
    const { path } = await writePicturesWorkbook()
    const stream = t.mock.method(ZipArchive.prototype, 'stream')
    const bytes = t.mock.method(ZipArchive.prototype, 'bytes')
    const text = t.mock.method(ZipArchive.prototype, 'text')
    const rows = await rowsOf(path)
    assert.equal(rows.length, 31)

    const opened = [stream, bytes, text].flatMap((mock) => mock.mock.calls.map((call) => String(call.arguments[0])))
    assert.ok(opened.length > 0)
    assert.ok(opened.includes('xl/worksheets/sheet1.xml'))
    assert.deepEqual(
      opened.filter((name) => name.startsWith('xl/media/') || name.startsWith('xl/drawings/') || name.startsWith('xl/worksheets/_rels/')),
      [],
    )
  })

  it('rejects with FCT_E134 naming maxEntries and saying how to raise it when the archive exceeds it (SPR-P23)', async () => {
    const { path } = await writePicturesWorkbook()
    await assert.rejects(rowsOf(path, { limits: { maxEntries: 5 } }), (error: unknown) => {
      assert.ok(isFactoriaError(error), String(error))
      assert.equal(error.code, 'FCT_E134')
      assert.equal(error.meta.limit, 'maxEntries')
      assert.match(error.message, /maxEntries/)
      assert.match(error.message, /Raise maxEntries/)
      return true
    })
  })

  it('reads all 31 rows when maxEntries allows the archive', async () => {
    const { path } = await writePicturesWorkbook()
    const rows = await rowsOf(path, { limits: { maxEntries: 1000 } })
    assert.equal(rows.length, 31)
  })

  it('keeps the default maxEntries at 10 000', () => {
    assert.equal(DEFAULT_LIMITS.maxEntries, 10_000)
  })
})
