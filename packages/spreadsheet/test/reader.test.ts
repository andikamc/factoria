import assert from 'node:assert/strict'
import { createWriteStream } from '@factoria-js/support/fs'
import { writeFile } from '@factoria-js/support/fs/promises'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, headerKeys, isDateFormat, openWorkbook, phpNumber, readWorkbook, slugHeader } from '../src/index.ts'
import type { SheetRow } from '../src/index.ts'
import { ZipWriter } from '../src/zip/writer.ts'
import { cleanup, openpyxl, openpyxlAvailable, tempFile } from './helpers.ts'

after(cleanup)

const collect = async (iterable: AsyncIterable<SheetRow>): Promise<SheetRow[]> => {
  const rows: SheetRow[] = []
  for await (const row of iterable) rows.push(row)
  return rows
}

const failsWith = async (iterable: AsyncIterable<SheetRow>, code: string, meta?: Record<string, unknown>): Promise<void> => {
  await assert.rejects(collect(iterable), (error: unknown) => {
    assert.ok(isFactoriaError(error), String(error))
    assert.equal(error.code, code, error.message)
    for (const [key, value] of Object.entries(meta ?? {})) assert.equal(error.meta[key], value)
    return true
  })
}

/** A workbook built part by part, so a test can put anything (or anything broken) inside. */
async function rawWorkbook(path: string, parts: Readonly<Record<string, string>>, order?: readonly string[]): Promise<void> {
  const zip = new ZipWriter(createWriteStream(path))
  for (const name of order ?? Object.keys(parts)) await zip.text(name, parts[name]!)
  await zip.close()
}

const MINIMAL = {
  '[Content_Types].xml':
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
  'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Nama</t></si><si><r><t>Toko </t></r><r><rPr><b/></rPr><t>Utama</t></r><rPh><t>ignored</t></rPh></si></sst>',
}

const sheetXml = (rows: string): string => `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`

describe('readWorkbook', () => {
  it('reads a sheet stored before sharedStrings.xml (order inside the ZIP does not matter), rich text joined', async () => {
    const path = tempFile('order.xlsx')
    const parts = { ...MINIMAL, 'xl/worksheets/sheet1.xml': sheetXml('<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="C2"><v>5</v></c></row>') }
    await rawWorkbook(path, parts, ['xl/worksheets/sheet1.xml', '[Content_Types].xml', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml'])
    const rows = await collect(readWorkbook(path))
    assert.deepEqual(rows.map((row) => [row.row, row.values]), [
      [1, ['Nama']],
      [2, ['Toko Utama', null, 5]],
    ])
  })

  it('maps rows to header keys (raw or slug), keeps cells past the header, and skips empty rows', async () => {
    const path = tempFile('headers.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('S')
    await sheet.addRow(['Nama Toko (Utama)', '', 'Nama Toko (Utama)', 'Kode-Area'])
    await sheet.addRow([])
    await sheet.addRow(['A', 1, 'B', 'x', 'extra'])
    await book.close()
    const raw = await collect(readWorkbook(path, { headers: 'raw' }))
    assert.deepEqual(raw.map((row) => row.values), [{ 'Nama Toko (Utama)': 'A', col_2: 1, 'Nama Toko (Utama)_2': 'B', 'Kode-Area': 'x', col_5: 'extra' }])
    const slug = await collect(readWorkbook(path, { headers: 'slug' }))
    assert.deepEqual(Object.keys(slug[0]!.values), ['nama_toko_utama', 'col_2', 'nama_toko_utama_2', 'kode_area', 'col_5'])
  })

  it('reproduces the PHP importer: numbers as PHP 7 strings, dates as Y-m-d (H:i:s), booleans as 1/0', async () => {
    assert.equal(phpNumber(1250001), '1250001')
    assert.equal(phpNumber(0.1 + 0.2), '0.3')
    assert.equal(phpNumber(1 / 3), '0.33333333333333')
    assert.equal(phpNumber(1e20), '1.0E+20')
    assert.equal(phpNumber(0.00001), '1.0E-5')
    // Whole numbers that fit PHP's 64-bit int print every digit, as PHP reads them as ints, not floats.
    assert.equal(phpNumber(1e15), '1000000000000000')
    assert.equal(phpNumber(1_234_567_890_123_456), '1234567890123456')
    assert.equal(phpNumber(-384_207_725_524_902_336), '-384207725524902336')
    // A float with 15+ integer digits is in E notation at precision 14 (the boundary is 14, not 15).
    assert.equal(phpNumber(123_456_789_012_345.6), '1.2345678901235E+14')
    assert.equal(phpNumber(12_345_678_901_234.5), '12345678901234')
    // Exact ties at the 15th digit round half to even, as PHP 8.4 prints them (checked against php -r).
    // JavaScript's toPrecision rounds these up, which is the mistake a hand port makes.
    assert.equal(phpNumber(12_149_047_851.5625), '12149047851.562')
    assert.equal(phpNumber(-21_438_598.632_812_5), '-21438598.632812')
    assert.equal(phpNumber(-4_724_426_269.531_25), '-4724426269.5312')
    // Subnormals print the double's exact value, not its shortest form.
    assert.equal(phpNumber(5e-324), '4.9406564584125E-324')
    const path = tempFile('php.xlsx')
    const book = createWorkbook(path)
    await book.addWorksheet('S').addRow([12.5, Temporal.PlainDate.from('2026-11-06'), Temporal.PlainDateTime.from('2026-11-06T13:05:09'), true, 'text'])
    await book.close()
    const [row] = await collect(readWorkbook(path, { values: 'php' }))
    assert.deepEqual(row!.values, ['12.5', '2026-11-06', '2026-11-06 13:05:09', '1', 'text'])
  })

  it('detects dates from built-in and custom number formats, ignoring quoted text and colours', () => {
    assert.equal(isDateFormat('dd/mm/yyyy'), true)
    assert.equal(isDateFormat('[$-421]d mmmm yyyy'), true)
    assert.equal(isDateFormat('"Day" 0'), false)
    assert.equal(isDateFormat('[Red]#,##0.00'), false)
    assert.equal(isDateFormat('0.00\\h'), false)
    assert.deepEqual(headerKeys(['A', null, 'A'], 'slug'), ['a', 'col_2', 'a_2'])
    // NFKD turns é into e and º (ordinal indicator) into o; the dash and other symbols go.
    assert.equal(slugHeader('Café — Nº 1'), 'cafe_no_1')
  })

  it('refuses a zip bomb before it is inflated (FCT_E134, meta.limit)', async () => {
    const path = tempFile('bomb.xlsx')
    // 64 MiB of one repeated byte deflates to about 64 KiB: a ratio near 1000.
    const zero = '0'.repeat(64 * 1024 * 1024)
    await rawWorkbook(path, { ...MINIMAL, 'xl/worksheets/sheet1.xml': sheetXml(`<row r="1"><c r="A1" t="inlineStr"><is><t>${zero}</t></is></c></row>`) })
    await failsWith(readWorkbook(path), 'FCT_E134', { limit: 'maxRatio' })
    await failsWith(readWorkbook(path, { limits: { maxRatio: 10_000, maxEntryBytes: 1024 * 1024 } }), 'FCT_E134', { limit: 'maxEntryBytes' })
  })

  it('refuses a DOCTYPE, so no entity can be declared or expanded', async () => {
    const path = tempFile('doctype.xlsx')
    const laugh = '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;">]>'
    await rawWorkbook(path, { ...MINIMAL, 'xl/worksheets/sheet1.xml': `<?xml version="1.0"?>${laugh}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&lol2;</t></is></c></row></sheetData></worksheet>` })
    await failsWith(readWorkbook(path), 'FCT_E135')
  })

  it('refuses an entry name that leaves the archive, a non-workbook, a missing sheet, a missing header', async () => {
    const traversal = tempFile('traversal.xlsx')
    await rawWorkbook(traversal, { ...MINIMAL, 'xl/worksheets/sheet1.xml': sheetXml(''), '../../etc/evil.xml': 'x' })
    await failsWith(readWorkbook(traversal), 'FCT_E135')

    const pdf = tempFile('report.xlsx')
    await writeFile(pdf, '%PDF-1.7\n%âãÏÓ\n1 0 obj << /Type /Catalog >> endobj\n')
    await failsWith(readWorkbook(pdf), 'FCT_E135')

    const zipOnly = tempFile('notexcel.xlsx')
    await rawWorkbook(zipOnly, { 'readme.txt': 'hello' })
    await failsWith(readWorkbook(zipOnly), 'FCT_E135')

    const ok = tempFile('ok.xlsx')
    await rawWorkbook(ok, { ...MINIMAL, 'xl/worksheets/sheet1.xml': sheetXml('') })
    await failsWith(readWorkbook(ok, { sheets: ['Nope'] }), 'FCT_E135')
    await failsWith(readWorkbook(ok, { headers: 'raw' }), 'FCT_E135')
  })

  it('stops at the row limit with FCT_E134, and a truncated file is FCT_E135, not a crash', async () => {
    const path = tempFile('rows.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('S')
    for (let n = 0; n < 100; n++) await sheet.addRow([n])
    await book.close()
    await failsWith(readWorkbook(path, { limits: { rows: 10 } }), 'FCT_E134', { limit: 'rows' })
    const { readFile } = await import('@factoria-js/support/fs/promises')
    const bytes = await readFile(path)
    const cut = tempFile('cut.xlsx')
    await writeFile(cut, bytes.subarray(0, Math.floor(bytes.length / 2)))
    await failsWith(readWorkbook(cut), 'FCT_E135')
  })

  it('extraCells: "drop" keeps only the header keys, and onHeader reports the keys once, even with no rows', async () => {
    const path = tempFile('extras.xlsx')
    const book = createWorkbook(path)
    const data = book.addWorksheet('Data')
    await data.addRow(['Store ID', 'Nama'])
    await data.addRow(['S1', 'Toko', 'stray'])
    const empty = book.addWorksheet('Empty')
    await empty.addRow(['Only', 'Header'])
    await book.close()
    const headers: string[][] = []
    const rows = await collect(readWorkbook(path, { headers: 'slug', extraCells: 'drop', onHeader: ({ keys }) => headers.push([...keys]) }))
    assert.deepEqual(rows.map((row) => row.values), [{ store_id: 'S1', nama: 'Toko' }])
    assert.deepEqual(headers, [['store_id', 'nama']])
    const emptyHeaders: string[][] = []
    assert.deepEqual(await collect(readWorkbook(path, { sheets: ['Empty'], headers: 'slug', onHeader: ({ keys }) => emptyHeaders.push([...keys]) })), [])
    assert.deepEqual(emptyHeaders, [['only', 'header']])
  })

  it('lists sheets with their state, and reads by name (case-insensitive) or index', async () => {
    const path = tempFile('many.xlsx')
    const book = createWorkbook(path)
    await book.addWorksheet('Visible').addRow(['v'])
    await book.addWorksheet('Secret', { state: 'hidden' }).addRow(['s'])
    await book.close()
    await using workbook = await openWorkbook(path)
    assert.deepEqual(workbook.sheets.map((sheet) => [sheet.name, sheet.state]), [
      ['Visible', 'visible'],
      ['Secret', 'hidden'],
    ])
    assert.deepEqual((await collect(workbook.rows('secret'))).map((row) => row.values), [['s']])
    assert.deepEqual((await collect(workbook.rows(0))).map((row) => row.values), [['v']])
  })

  it('reads a workbook openpyxl wrote (shared strings, styles, dates, booleans, formulas)', { skip: openpyxlAvailable() ?? false }, async () => {
    const path = tempFile('openpyxl.xlsx')
    openpyxl<null>(
      path,
      `import datetime
wb = openpyxl.Workbook()
ws = wb.active
ws.title = 'Dari Python'
ws.append(['Nama', 'Nilai', 'Tanggal', 'Aktif', 'Total'])
ws.append(['satu', 1.25, datetime.datetime(2026, 11, 6), True, '=B2*2'])
ws.append(['dua', 2, datetime.datetime(2026, 11, 7, 13, 30), False, None])
wb.save(sys.argv[1])
print('null')`,
    )
    const rows = await collect(readWorkbook(path, { headers: 'slug', values: 'php' }))
    assert.deepEqual(rows.map((row) => row.values), [
      { nama: 'satu', nilai: '1.25', tanggal: '2026-11-06', aktif: '1', total: null },
      { nama: 'dua', nilai: '2', tanggal: '2026-11-07 13:30:00', aktif: '0', total: null },
    ])
  })
})
