import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, ZipArchive } from '../src/index.ts'
import { previewWorkbook } from '../src/read/workbook.ts'
import { cleanup, tempFile } from './helpers.ts'

after(cleanup)

const partText = async (path: string, name: string): Promise<string> => {
  const archive = await ZipArchive.open(path)
  try {
    return await archive.text(name)
  } finally {
    await archive.close()
  }
}

const sheetXml = (path: string, index: number): Promise<string> => partText(path, `xl/worksheets/sheet${index}.xml`)

const count = (xml: string, tag: string): number => xml.split(tag).length - 1

/** Writes a sheet of 5 data rows with a two-row header block, limited to 4 rows per sheet so it splits. */
const splitting = async (path: string, extra: Record<string, unknown> = {}) => {
  const workbook = createWorkbook(path)
  const sheet = workbook.addWorksheet('Data', {
    columns: [{ header: 'Name' }, { header: 'Qty' }],
    rowLimit: 4,
    headerRows: [[{ value: 'Report', style: { font: { bold: true } } }, null]],
    headerMerges: ['A1:B1'],
    headerHeight: 30,
    ...extra,
  })
  for (let i = 1; i <= 5; i++) await sheet.addRow([`n${i}`, i])
  return { workbook, sheet }
}

describe('header block', () => {
  it('writes headerRows, headerMerges and headerHeight on every split part and counts only data rows', async () => {
    const path = tempFile('block.xlsx')
    const { workbook, sheet } = await splitting(path)
    const result = await workbook.close()

    assert.equal(sheet.rows, 5)
    assert.equal(result.rows, 5)
    // Two header rows leave two data rows per part of four.
    assert.deepEqual(result.sheets, [
      { name: 'Data', rows: 2 },
      { name: 'Data (2)', rows: 2 },
      { name: 'Data (3)', rows: 1 },
    ])

    for (const index of [1, 2, 3]) {
      const xml = await sheetXml(path, index)
      // Row 1 is the headerRows row, row 2 the column header; both carry the header height.
      assert.equal(count(xml, '<row r="1" ht="30" customHeight="1"'), 1)
      assert.equal(count(xml, '<row r="2" ht="30" customHeight="1"'), 1)
      assert.match(xml, /<mergeCells count="1"><mergeCell ref="A1:B1"\/><\/mergeCells>/)
    }
  })

  it('autoFilter true starts at the column header row when a header block is written', async () => {
    const path = tempFile('filter.xlsx')
    const workbook = createWorkbook(path)
    const sheet = workbook.addWorksheet('F', {
      columns: [{ header: 'A' }, { header: 'B' }],
      headerRows: [['title']],
      autoFilter: true,
    })
    await sheet.addRow(['x', 1])
    await workbook.close()
    assert.match(await sheetXml(path, 1), /<autoFilter ref="A2:B3"\/>/)
  })

  it('print repeatHeader repeats the whole block as $1:$N', async () => {
    const path = tempFile('print.xlsx')
    const workbook = createWorkbook(path)
    const sheet = workbook.addWorksheet('P', {
      columns: [{ header: 'A' }],
      headerRows: [['t1'], ['t2']],
      print: { repeatHeader: true },
    })
    await sheet.addRow(['x'])
    await workbook.close()
    const workbookXml = await partText(path, 'xl/workbook.xml')
    assert.match(workbookXml, /_xlnm\.Print_Titles[^>]*>'P'!\$1:\$3</)
  })

  it('rejects headerMerges outside the block and overlapping header merges', () => {
    const workbook = createWorkbook(tempFile('bad-header.xlsx'))
    assert.throws(() => workbook.addWorksheet('O', { columns: [{ header: 'A' }], headerRows: [['t']], headerMerges: ['A1:A3'] }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    assert.throws(() => workbook.addWorksheet('O2', { columns: [{ header: 'A' }], headerRows: [['t']], headerMerges: ['A1:B1', 'B1:C1'] }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
  })

  it('rejects a headerHeight outside (0, 409] and too many headerRows', () => {
    const workbook = createWorkbook(tempFile('bad-height.xlsx'))
    assert.throws(() => workbook.addWorksheet('H', { headerHeight: 0 }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    assert.throws(() => workbook.addWorksheet('H2', { headerHeight: 410 }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    assert.throws(() => workbook.addWorksheet('H3', { headerRows: Array.from({ length: 101 }, () => ['x']) }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
  })

  it('mergeCells refuses overlap, reversed and out-of-bounds ranges but keeps A1:A1', async () => {
    const path = tempFile('merge.xlsx')
    const workbook = createWorkbook(path)
    const sheet = workbook.addWorksheet('M', { columns: [{ header: 'A' }] })
    sheet.mergeCells('A1:A1')
    sheet.mergeCells('B1:C1')
    assert.throws(() => sheet.mergeCells('C1:D1'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    assert.throws(() => sheet.mergeCells('D2:A2'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    assert.throws(() => sheet.mergeCells('XFE1:XFE1'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    assert.throws(() => sheet.mergeCells('A1048577:A1048577'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    await sheet.addRow(['x'])
    await workbook.close()
  })

  it('a header merge clashes with a later mergeCells call before any row is written', () => {
    const workbook = createWorkbook(tempFile('clash.xlsx'))
    const sheet = workbook.addWorksheet('C', { columns: [{ header: 'A' }], headerRows: [['t']], headerMerges: ['A1:A1'] })
    assert.throws(() => sheet.mergeCells('A1:B1'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
  })

  it('previewWorkbook reports sheetCount, counts code points, and honours booleanCase', async () => {
    const path = tempFile('preview.xlsx')
    const workbook = createWorkbook(path)
    const first = workbook.addWorksheet('One', { columns: [{ header: 'T' }, { header: 'B' }] })
    await first.addRow(['abcd', true])
    workbook.addWorksheet('Two', { columns: [{ header: 'X' }] })
    await workbook.close()

    const lower = await previewWorkbook(path, { maxCellChars: 2 })
    assert.equal(lower.sheetCount, 2)
    assert.equal(lower.sheets.length, 2)
    assert.equal(lower.sheets[0]!.rows[1]![0], 'ab')
    assert.equal(lower.sheets[0]!.rows[1]![1], 'tr')

    const upper = await previewWorkbook(path, { booleanCase: 'upper' })
    assert.equal(upper.sheets[0]!.rows[1]![1], 'TRUE')
  })

  it('keeps emoji and other non-BMP text, drops lone surrogates, and previews by code point', async () => {
    const path = tempFile('emoji.xlsx')
    const workbook = createWorkbook(path)
    const sheet = workbook.addWorksheet('Emoji 😀', { columns: [{ header: 'T' }, { header: 'Lone' }] })
    await sheet.addRow(['a😀b', 'x\ud800y\udc00z'])
    await workbook.close()

    const xml = await sheetXml(path, 1)
    assert.ok(xml.includes('a😀b'), 'the surrogate pair is written')
    assert.ok(xml.includes('xyz'), 'unpaired surrogates are removed')

    const preview = await previewWorkbook(path, { maxCellChars: 2 })
    assert.equal(preview.sheets[0]!.name, 'Emoji 😀')
    assert.equal(preview.sheets[0]!.rows[1]![0], 'a😀')
  })
})
