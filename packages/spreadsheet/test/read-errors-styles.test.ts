import assert from 'node:assert/strict'
import { createWriteStream } from '@factoria-js/support/fs'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, readCellStyles, readWorkbook } from '../src/index.ts'
import type { ReadErrorInfo, ReadOptions } from '../src/index.ts'
import { ZipWriter } from '../src/zip/writer.ts'
import { cleanup, tempFile } from './helpers.ts'

after(cleanup)

/** A zip that is not a workbook: it has no xl/workbook.xml, so it is a readable ZIP but not an XLSX. */
async function zipOnly(path: string): Promise<void> {
  const zip = new ZipWriter(createWriteStream(path))
  await zip.text('readme.txt', 'not a workbook')
  await zip.close()
}

async function errorOf(run: () => Promise<unknown>): Promise<{ code: string; message: string; meta: Record<string, unknown> }> {
  try {
    await run()
  } catch (error) {
    assert.ok(isFactoriaError(error), String(error))
    return { code: error.code, message: error.message, meta: error.meta }
  }
  assert.fail('expected a read error')
}

const collect = async (options: ReadOptions, path: string): Promise<void> => {
  for await (const row of readWorkbook(path, options)) void row
}

describe('read error reasons', () => {
  it('gives a file that is not an xlsx the reason not-xlsx, with FCT_E135', async () => {
    const path = tempFile('zip-only.zip')
    await zipOnly(path)
    const error = await errorOf(() => collect({}, path))
    assert.equal(error.code, 'FCT_E135')
    assert.equal(error.meta.reason, 'not-xlsx')
    assert.match(error.message, /not an XLSX workbook/)
  })

  it('gives a missing sheet the reason no-such-sheet, with the sheet name and the sheet list', async () => {
    const path = tempFile('two.xlsx')
    const book = createWorkbook(path)
    book.addWorksheet('Alpha')
    book.addWorksheet('Beta')
    await book.close()
    const error = await errorOf(() => collect({ sheets: ['Nope'] }, path))
    assert.equal(error.code, 'FCT_E135')
    assert.equal(error.meta.reason, 'no-such-sheet')
    assert.equal(error.meta.sheet, 'Nope')
    assert.deepEqual(error.meta.sheets, ['Alpha', 'Beta'])
    assert.match(error.message, /named "Nope"\. Sheets: Alpha, Beta\./)
  })

  it('gives none of the sheetAny candidates the reason no-candidate-sheet, with the candidates', async () => {
    const path = tempFile('any.xlsx')
    const book = createWorkbook(path)
    book.addWorksheet('Alpha')
    await book.close()
    const error = await errorOf(() => collect({ sheetAny: ['X', 9] }, path))
    assert.equal(error.meta.reason, 'no-candidate-sheet')
    assert.deepEqual(error.meta.sheetAny, ['X', 9])
  })

  it('gives a sheets and sheetAny together the reason sheets-and-sheet-any', async () => {
    const path = tempFile('both.xlsx')
    const book = createWorkbook(path)
    book.addWorksheet('Alpha')
    await book.close()
    const error = await errorOf(() => collect({ sheets: ['Alpha'], sheetAny: ['Alpha'] }, path))
    assert.equal(error.meta.reason, 'sheets-and-sheet-any')
  })

  it('gives a row limit the reason limit and keeps meta.limit', async () => {
    const path = tempFile('rows.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('S')
    for (let row = 0; row < 3; row++) await sheet.addRow(['x'])
    await book.close()
    const error = await errorOf(() => collect({ limits: { rows: 2 } }, path))
    assert.equal(error.code, 'FCT_E134')
    assert.equal(error.meta.reason, 'limit')
    assert.equal(error.meta.limit, 'rows')
  })

  it('a messages hook replaces the text and keeps code and meta', async () => {
    const path = tempFile('hook.zip')
    await zipOnly(path)
    const seen: ReadErrorInfo[] = []
    const error = await errorOf(() =>
      collect(
        {
          messages: (info) => {
            seen.push(info)
            return 'Berkas ini bukan workbook.'
          },
        },
        path,
      ),
    )
    assert.equal(error.message, 'Berkas ini bukan workbook.')
    assert.equal(error.code, 'FCT_E135')
    assert.equal(error.meta.reason, 'not-xlsx')
    assert.equal(seen.length, 1)
    assert.equal(seen[0]!.code, 'FCT_E135')
    assert.equal(seen[0]!.reason, 'not-xlsx')
  })

  it('a messages hook that returns undefined keeps the English text', async () => {
    const path = tempFile('keep.zip')
    await zipOnly(path)
    const error = await errorOf(() => collect({ messages: () => undefined }, path))
    assert.match(error.message, /not an XLSX workbook: it has no xl\/workbook\.xml\./)
    assert.equal(error.meta.reason, 'not-xlsx')
  })

  it('a messages hook reaches a limit message too, with its meta.limit', async () => {
    const path = tempFile('hook-limit.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('S')
    for (let row = 0; row < 3; row++) await sheet.addRow(['x'])
    await book.close()
    const error = await errorOf(() => collect({ limits: { rows: 1 }, messages: (info) => (info.reason === 'limit' ? `Batas: ${String(info.meta.limit)}` : undefined) }, path))
    assert.equal(error.message, 'Batas: rows')
    assert.equal(error.meta.limit, 'rows')
  })
})

describe('readCellStyles', () => {
  it('gives a Date in a column with no numFmt the writer datetime format yyyy-mm-dd hh:mm:ss', async () => {
    const path = tempFile('date-only.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Dates', { columns: [{ key: 'when', header: 'Waktu' }] })
    await sheet.addRow({ when: new Date(Date.UTC(2026, 0, 15)) })
    await book.close()
    const styles = await readCellStyles(path)
    // A JavaScript Date is always a datetime for the writer; only a Temporal.PlainDate gets yyyy-mm-dd.
    assert.equal(styles.find((cell) => cell.ref === 'A2')?.numFmt, 'yyyy-mm-dd hh:mm:ss')
  })

  it('reads the header style, a bold cell, a fill, a date format and a cellStyle back from a written workbook', async () => {
    const path = tempFile('styled.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Styled', {
      columns: [
        { key: 'name', header: 'Nama' },
        { key: 'when', header: 'Waktu', style: { numFmt: '#,##0.00' } },
        { key: 'status', header: 'Status', cellStyle: (value) => (value === 'ok' ? { fill: { color: 'FF00FF00' } } : undefined) },
      ],
    })
    await sheet.addRow({ name: 'Toko A', when: 1234.5, status: 'ok' })
    await sheet.addRow({ name: { value: 'Toko B', style: { font: { bold: true } } }, when: new Date(Date.UTC(2026, 0, 15)), status: 'x' })
    await book.close()

    const styles = await readCellStyles(path)
    const byRef = new Map(styles.map((cell) => [cell.ref, cell]))

    // Header row: bold by default (sheet headerStyle).
    assert.equal(byRef.get('A1')?.bold, true)
    // A bold cell from its own style.
    assert.equal(byRef.get('A3')?.bold, true)
    // A column numFmt that is a custom code comes back as written.
    assert.equal(byRef.get('B2')?.numFmt, '#,##0.00')
    // A cellStyle fill comes back as ARGB.
    assert.equal(byRef.get('C2')?.fill, 'FF00FF00')
    // The column's numFmt wins over the writer's date format, so B3 shows the column format.
    assert.equal(byRef.get('B3')?.numFmt, '#,##0.00')
    // A plain cell with no style has no attributes beyond its ref.
    assert.deepEqual(byRef.get('A2'), { ref: 'A2' })
  })

  it('returns the built-in number format of id 14 as its standard code, and an unknown id as builtin:<id>', async () => {
    const path = tempFile('builtin.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('B')
    await sheet.addRow([{ value: 1, style: { numFmt: 14 } }, { value: 2, style: { numFmt: 9 } }, { value: 3, style: { numFmt: 37 } }])
    await book.close()
    const styles = await readCellStyles(path)
    assert.equal(styles.find((cell) => cell.ref === 'A1')?.numFmt, 'mm-dd-yy')
    assert.equal(styles.find((cell) => cell.ref === 'B1')?.numFmt, '0%')
    assert.equal(styles.find((cell) => cell.ref === 'C1')?.numFmt, 'builtin:37')
  })

  it('reads the sheet named in options, not the first', async () => {
    const path = tempFile('two-styles.xlsx')
    const book = createWorkbook(path)
    const first = book.addWorksheet('First')
    await first.addRow(['plain'])
    const second = book.addWorksheet('Second')
    await second.addRow([{ value: 'bold', style: { font: { bold: true } } }])
    await book.close()
    const styles = await readCellStyles(path, { sheet: 'Second' })
    assert.deepEqual(styles, [{ ref: 'A1', bold: true }])
  })
})
