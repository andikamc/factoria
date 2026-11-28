import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, ZipArchive } from '../src/index.ts'
import { xlsxWriter } from '../src/reports.ts'
import { cleanup, openpyxl, openpyxlAvailable, tempFile } from './helpers.ts'

after(cleanup)

const LEGACY_TAIL = '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>'

/** The XML of one part of the written workbook. */
const partText = async (path: string, name: string): Promise<string> => {
  const archive = await ZipArchive.open(path)
  try {
    return await archive.text(name)
  } finally {
    await archive.close()
  }
}

/** Index of a tag in the sheet XML, failing when it is absent. */
const at = (xml: string, tag: string): number => {
  const index = xml.indexOf(tag)
  assert.notEqual(index, -1, `${tag} is missing from the sheet`)
  return index
}

describe('print setup', () => {
  it('landscape and fit to one page write sheetPr/pageSetUpPr and pageSetup in schema order', async () => {
    const path = tempFile('landscape.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Report', { columns: [{ header: 'A' }], print: { orientation: 'landscape', paperSize: 'a4', fitToWidth: 1, fitToHeight: 1 } })
    await sheet.addRow(['x'])
    await book.close()
    const xml = await partText(path, 'xl/worksheets/sheet1.xml')
    assert.ok(xml.includes('<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'))
    assert.ok(xml.includes('<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="1"/>'))
    const order = ['<sheetPr', '<sheetViews', '<sheetFormatPr', '<sheetData', '<pageMargins', '<pageSetup', '</worksheet>']
    const positions = order.map((tag) => at(xml, tag))
    assert.deepEqual(positions.toSorted((a, b) => a - b), positions)
  })

  it('a tab colour and fit to page share one sheetPr, with tabColor first', async () => {
    const path = tempFile('tab-fit.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Tab', { tabColor: '#FF0000', print: { fitToWidth: 1 } })
    await sheet.addRow(['x'])
    await book.close()
    const xml = await partText(path, 'xl/worksheets/sheet1.xml')
    assert.equal(xml.split('<sheetPr').length - 1, 1)
    assert.ok(xml.includes('<sheetPr><tabColor rgb="FFFF0000"/><pageSetUpPr fitToPage="1"/></sheetPr>'))
  })

  it('repeatHeader writes Print_Titles with the quoted sheet name and each sheet index', async () => {
    const path = tempFile('titles.xlsx')
    const book = createWorkbook(path)
    const first = book.addWorksheet("Jan's", { columns: [{ header: 'A' }], print: { repeatHeader: true } })
    await first.addRow(['x'])
    const second = book.addWorksheet('Feb', { columns: [{ header: 'B' }], print: { repeatHeader: true } })
    await second.addRow(['y'])
    await book.close()
    const workbook = await partText(path, 'xl/workbook.xml')
    assert.ok(workbook.includes(`<definedName name="_xlnm.Print_Titles" localSheetId="0">'Jan''s'!$1:$1</definedName>`))
    assert.ok(workbook.includes(`<definedName name="_xlnm.Print_Titles" localSheetId="1">'Feb'!$1:$1</definedName>`))
    assert.ok(workbook.indexOf('<definedNames>') > workbook.indexOf('</sheets>'))
    assert.ok(workbook.indexOf('<definedNames>') < workbook.indexOf('<calcPr'))
  })

  it('gridLines and center write printOptions before pageMargins', async () => {
    const path = tempFile('options.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Grid', { print: { gridLines: true, center: true } })
    await sheet.addRow(['x'])
    await book.close()
    const xml = await partText(path, 'xl/worksheets/sheet1.xml')
    assert.ok(xml.includes('<printOptions gridLines="1" horizontalCentered="1"/>'))
    assert.ok(at(xml, '<printOptions') < at(xml, '<pageMargins'))
  })

  it('custom margins replace only the values given', async () => {
    const path = tempFile('margins.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Margins', { print: { margins: { left: 1 } } })
    await sheet.addRow(['x'])
    await book.close()
    const xml = await partText(path, 'xl/worksheets/sheet1.xml')
    assert.ok(xml.includes('<pageMargins left="1" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>'))
  })

  it('without print the sheet keeps the old tail and writes no print parts', async () => {
    const path = tempFile('plain.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Plain', { columns: [{ header: 'A' }] })
    await sheet.addRow(['x'])
    await book.close()
    const xml = await partText(path, 'xl/worksheets/sheet1.xml')
    assert.ok(xml.endsWith(LEGACY_TAIL))
    for (const absent of ['pageSetup', 'printOptions', 'pageSetUpPr']) assert.ok(!xml.includes(absent), `${absent} must not appear`)
    const workbook = await partText(path, 'xl/workbook.xml')
    assert.ok(!workbook.includes('definedNames'))
    assert.ok(workbook.includes('</sheets><calcPr'))
  })

  it('refuses a fitToWidth below 1 with FCT_E136', () => {
    assert.throws(
      () => createWorkbook(tempFile('bad.xlsx')).addWorksheet('Bad', { print: { fitToWidth: 0 } }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136',
    )
  })

  it('xlsxWriter passes print through to the worksheet', async () => {
    const path = tempFile('reports-print.xlsx')
    const writer = xlsxWriter({ worksheet: { print: { orientation: 'landscape', fitToWidth: 1, fitToHeight: 1 } } })
    // xlsxWriter always defines open; the assertion fails the test loudly if that ever changes.
    assert.ok(writer.open !== undefined)
    const sink = await writer.open(path, [{ key: 'name', label: 'Name' }], new AbortController().signal)
    await sink.row(['Ada'])
    await sink.close()
    const xml = await partText(path, 'xl/worksheets/sheet1.xml')
    assert.ok(xml.includes('<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="1"/>'))
  })

  it('openpyxl reads landscape and fit to page', async (t) => {
    const skip = openpyxlAvailable()
    if (skip !== undefined) return t.skip(skip)
    const path = tempFile('openpyxl-print.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Print', { columns: [{ header: 'A' }], print: { orientation: 'landscape', fitToWidth: 1, fitToHeight: 1 } })
    await sheet.addRow(['x'])
    await book.close()
    const seen = openpyxl<{ orientation: string; fitToPage: boolean }>(
      path,
      `wb = openpyxl.load_workbook(sys.argv[1])\nws = wb['Print']\njson.dump({'orientation': ws.page_setup.orientation, 'fitToPage': bool(ws.sheet_properties.pageSetUpPr.fitToPage)}, sys.stdout)`,
    )
    assert.equal(seen.orientation, 'landscape')
    assert.equal(seen.fitToPage, true)
  })
})
