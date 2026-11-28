import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, readWorkbook } from '../src/index.ts'
import type { SheetRow } from '../src/index.ts'
import { ZipArchive } from '../src/zip/reader.ts'
import { cleanup, tempFile } from './helpers.ts'

after(cleanup)

const partOf = async (path: string, name: string): Promise<string> => {
  const archive = await ZipArchive.open(path)
  try {
    return await archive.text(name)
  } finally {
    await archive.close()
  }
}

const collect = async (iterable: AsyncIterable<SheetRow>): Promise<SheetRow[]> => {
  const rows: SheetRow[] = []
  for await (const row of iterable) rows.push(row)
  return rows
}

const isCode136 = (error: unknown): boolean => isFactoriaError(error) && error.code === 'FCT_E136'

/** The `<c>` opening tag of one cell, or an empty string when the sheet has no such cell. */
const cellTag = (sheet: string, reference: string): string => new RegExp(`<c r="${reference}"[^>]*>`).exec(sheet)?.[0] ?? ''

/** The `cellXfs` entries of styles.xml, in index order (index 0 is the default). */
const cellXfs = (styles: string): string[] => [...(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? '').matchAll(/<xf [^>]*>/g)].map((match) => match[0])

const attribute = (tag: string, name: string): string | undefined => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1]

/** The `xf` a cell points at, or an empty string when the cell has no style. */
const xfFor = (styles: string, sheet: string, reference: string): string => {
  const index = attribute(cellTag(sheet, reference), 's')
  return index === undefined ? '' : (cellXfs(styles)[Number(index)] ?? '')
}

const formatCode = (styles: string, id: string | undefined): string | undefined => (id === undefined ? undefined : new RegExp(`<numFmt numFmtId="${id}" formatCode="([^"]*)"`).exec(styles)?.[1])

describe('column cellStyle', () => {
  it('styles each data cell by its value, empty cells included, and leaves the header and undecided cells alone', async () => {
    const path = tempFile('cell-style.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Colour', {
      columns: [
        {
          key: 'v',
          header: 'Value',
          cellStyle: (value) => {
            if (value === null || value === undefined) return { fill: { color: '#FFFF00' } }
            return typeof value === 'number' && value > 10 ? { numFmt: '0.000' } : undefined
          },
        },
      ],
    })
    await sheet.addRow([5])
    await sheet.addRow([50])
    await sheet.addRow([null])
    await book.close()
    const styles = await partOf(path, 'xl/styles.xml')
    const body = await partOf(path, 'xl/worksheets/sheet1.xml')
    // The header keeps the sheet's bold headerStyle, which has no fill.
    assert.equal(attribute(xfFor(styles, body, 'A1'), 'fillId'), '0')
    // Undecided value: no style at all.
    assert.equal(xfFor(styles, body, 'A2'), '')
    assert.equal(formatCode(styles, attribute(xfFor(styles, body, 'A3'), 'numFmtId')), '0.000')
    // Empty cell with a style is written as a styled empty cell.
    assert.match(body, /<c r="A4" s="\d+"\/>/)
    assert.notEqual(attribute(xfFor(styles, body, 'A4'), 'fillId'), '0')
  })

  it('lets the cell own style win over the cellStyle result', async () => {
    const path = tempFile('cell-style-precedence.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Precedence', { columns: [{ key: 'v', header: 'V', cellStyle: () => ({ numFmt: '0.000' }) }] })
    await sheet.addRow([{ value: 5, style: { numFmt: '0.0000' } }])
    await book.close()
    const styles = await partOf(path, 'xl/styles.xml')
    const body = await partOf(path, 'xl/worksheets/sheet1.xml')
    assert.equal(formatCode(styles, attribute(xfFor(styles, body, 'A2'), 'numFmtId')), '0.0000')
  })

  it('shares one style entry across rows that get the same cellStyle result', async () => {
    const path = tempFile('cell-style-dedupe.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Many', { columns: [{ key: 'v', cellStyle: () => ({ fill: { color: '#FFFF00' } }) }] })
    for (let index = 0; index < 1_000; index++) await sheet.addRow([index])
    await book.close()
    const styles = await partOf(path, 'xl/styles.xml')
    // default + one fill (this sheet has no header row), however many rows use it.
    assert.equal(cellXfs(styles).length, 2)
  })
})

describe('autoWidth', () => {
  it('keeps today\'s defaults when no bounds are given: 8 to 80 characters, sampled from 100 rows, padding 2', async () => {
    const path = tempFile('auto-default.xlsx')
    const book = createWorkbook(path)
    const short = book.addWorksheet('Short', { columns: [{ key: 'a', header: 'Nama Toko', width: 'auto' }] })
    await short.addRow(['abc'])
    const long = book.addWorksheet('Long', { columns: [{ key: 'a', header: 'Nama Toko', width: 'auto' }] })
    await long.addRow(['x'.repeat(100)])
    await book.close()
    // "Nama Toko" is 9 characters: ceil(9 × 1.1) + 2 = 12. A 100-character value is clamped to 80.
    assert.match(await partOf(path, 'xl/worksheets/sheet1.xml'), /<col min="1" max="1" width="12" customWidth="1"\/>/)
    assert.match(await partOf(path, 'xl/worksheets/sheet2.xml'), /<col min="1" max="1" width="80" customWidth="1"\/>/)
  })

  it('applies sample, min, max and padding when given', async () => {
    const path = tempFile('auto-custom.xlsx')
    const book = createWorkbook(path)
    // Only the first row is measured, so the long value after it does not widen the column.
    const sampled = book.addWorksheet('Sampled', { columns: [{ key: 'a', header: 'A', width: 'auto' }], autoWidth: { sample: 1 } })
    await sampled.addRow(['abc'])
    await sampled.addRow(['x'.repeat(100)])
    const floor = book.addWorksheet('Floor', { columns: [{ key: 'a', header: 'Nama Toko', width: 'auto' }], autoWidth: { min: 20 } })
    await floor.addRow(['abc'])
    const ceiling = book.addWorksheet('Ceiling', { columns: [{ key: 'a', header: 'A', width: 'auto' }], autoWidth: { max: 15 } })
    await ceiling.addRow(['x'.repeat(100)])
    const padded = book.addWorksheet('Padded', { columns: [{ key: 'a', header: 'Nama Toko', width: 'auto' }], autoWidth: { min: 0, padding: 0 } })
    await padded.addRow(['abc'])
    await book.close()
    assert.match(await partOf(path, 'xl/worksheets/sheet1.xml'), /width="8" customWidth="1"/)
    assert.match(await partOf(path, 'xl/worksheets/sheet2.xml'), /width="20" customWidth="1"/)
    assert.match(await partOf(path, 'xl/worksheets/sheet3.xml'), /width="15" customWidth="1"/)
    // ceil(9 × 1.1) + 0 = 10.
    assert.match(await partOf(path, 'xl/worksheets/sheet4.xml'), /width="10" customWidth="1"/)
  })

  it('refuses a max above 255 or below min with FCT_E136', () => {
    const book = createWorkbook(tempFile('auto-invalid.xlsx'))
    assert.throws(() => book.addWorksheet('Big', { columns: [{ key: 'a', header: 'A', width: 'auto' }], autoWidth: { max: 256 } }), isCode136)
    assert.throws(() => book.addWorksheet('Inverted', { columns: [{ key: 'a', header: 'A', width: 'auto' }], autoWidth: { min: 10, max: 5 } }), isCode136)
  })
})

describe('byte-array cells', () => {
  it('writes a Uint8Array as an empty cell that keeps its style, not as JSON', async () => {
    const path = tempFile('bytes.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Bytes')
    await sheet.addRow([new Uint8Array([1, 2]), { value: new Uint8Array([3]), style: { font: { bold: true } } }])
    await book.close()
    const body = await partOf(path, 'xl/worksheets/sheet1.xml')
    assert.doesNotMatch(body, /\{"0"/)
    assert.doesNotMatch(body, /inlineStr/)
    assert.match(body, /<c r="B1" s="\d+"\/>/)
    const rows = await collect(readWorkbook(path, { skipEmptyRows: false }))
    assert.deepEqual(rows[0]!.values, [null, null])
  })
})

describe('readWorkbook sheetAny', () => {
  it('reads the first candidate sheet that exists, by name (case-insensitive) or index', async () => {
    const path = tempFile('any.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Beta')
    await sheet.addRow(['b1'])
    await book.close()
    const rows = await collect(readWorkbook(path, { sheetAny: ['Nope', 'beta'] }))
    assert.deepEqual(rows.map((row) => row.values), [['b1']])
    const byIndex = await collect(readWorkbook(path, { sheetAny: [7, 0] }))
    assert.deepEqual(byIndex.map((row) => row.values), [['b1']])
  })

  it('refuses when none of the candidates exists, naming all of them, with FCT_E135', async () => {
    const path = tempFile('any-none.xlsx')
    const book = createWorkbook(path)
    await book.addWorksheet('Beta').addRow(['b1'])
    await book.close()
    await assert.rejects(collect(readWorkbook(path, { sheetAny: ['X', 9] })), (error: unknown) => {
      assert.ok(isFactoriaError(error), String(error))
      assert.equal(error.code, 'FCT_E135')
      assert.ok(error.message.includes('"X"') && error.message.includes('index 9'), error.message)
      return true
    })
  })

  it('refuses sheetAny given together with sheets, with FCT_E135', async () => {
    const path = tempFile('any-both.xlsx')
    const book = createWorkbook(path)
    await book.addWorksheet('Beta').addRow(['b1'])
    await book.close()
    await assert.rejects(collect(readWorkbook(path, { sheets: ['Beta'], sheetAny: ['Beta'] })), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E135')
  })
})

describe('onHeader labels', () => {
  it('passes the original header texts next to the keys, blank ones as empty text', async () => {
    const path = tempFile('labels.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Head', { columns: [{ key: 'a', header: 'Nama Toko' }, { key: 'b' }, { key: 'c', header: 'Amount' }] })
    await sheet.addRow({ a: 'x', b: 'y', c: 1 })
    await book.close()
    const seen: unknown[] = []
    await collect(readWorkbook(path, { headers: 'slug', onHeader: (header) => seen.push(header) }))
    assert.deepEqual(seen, [{ sheet: 'Head', keys: ['nama_toko', 'col_2', 'amount'], labels: ['Nama Toko', '', 'Amount'] }])
  })
})
