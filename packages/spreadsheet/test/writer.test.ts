import assert from 'node:assert/strict'
import { readFile, stat } from '@factoria-js/support/fs/promises'
import { PassThrough } from 'node:stream'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, readWorkbook } from '../src/index.ts'
import type { SheetRow } from '../src/index.ts'
import { ZipArchive } from '../src/zip/reader.ts'
import { cleanup, openpyxl, openpyxlAvailable, tempFile } from './helpers.ts'

after(cleanup)

const rowsOf = async (path: string, options: Parameters<typeof readWorkbook>[1] = {}): Promise<SheetRow[]> => {
  const rows: SheetRow[] = []
  for await (const row of readWorkbook(path, options)) rows.push(row)
  return rows
}

const rejectsWith = async (promise: Promise<unknown>, code: string): Promise<void> => {
  await assert.rejects(promise, (error: unknown) => isFactoriaError(error) && error.code === code)
}

describe('createWorkbook', () => {
  it('round-trips every value type through the reader', async () => {
    const path = tempFile('values.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Values')
    await sheet.addRow(['text', 42, 1.5, -0.25, true, false, null, 2n ** 60n, 7n])
    await sheet.addRow([new Date('2026-11-06T12:34:56Z'), Temporal.PlainDate.from('2026-02-28'), Temporal.PlainDateTime.from('2026-02-28T08:15:30')])
    await sheet.addRow([{ formula: 'SUM(B1:C1)', result: 43.5 }, { text: 'site', hyperlink: 'https://example.com/?a=1&b="2"' }, { error: '#N/A' }])
    const result = await book.close()
    assert.deepEqual(result.sheets, [{ name: 'Values', rows: 3 }])
    const [first, second, third] = await rowsOf(path)
    assert.deepEqual(first!.values, ['text', 42, 1.5, -0.25, true, false, null, '1152921504606846976', 7])
    assert.deepEqual(second!.values, [new Date('2026-11-06T12:34:56Z'), new Date('2026-02-28T00:00:00Z'), new Date('2026-02-28T08:15:30Z')])
    assert.deepEqual(third!.values, [43.5, 'site', '#N/A'])
  })

  it('shows instants as wall-clock time in the workbook zone, and never shifts plain dates', async () => {
    const path = tempFile('zone.xlsx')
    const book = createWorkbook(path, { timezone: 'Asia/Jakarta' })
    const sheet = book.addWorksheet('Zone')
    await sheet.addRow([new Date('2026-11-06T00:00:00Z'), Temporal.Instant.from('2026-11-06T17:30:00Z'), Temporal.PlainDate.from('2026-11-06'), Temporal.ZonedDateTime.from('2026-11-06T09:00:00[Europe/Paris]')])
    await book.close()
    const [row] = await rowsOf(path, { values: 'php' })
    // 00:00 UTC is 07:00 WIB; 17:30 UTC is 00:30 the next day in Jakarta; a zoned value keeps its own clock.
    assert.deepEqual(row!.values, ['2026-11-06 07:00:00', '2026-11-07 00:30:00', '2026-11-06', '2026-11-06 09:00:00'])
  })

  it('refuses an unknown time zone when the workbook is created, not at row 400 000', () => {
    assert.throws(() => createWorkbook(tempFile('x.xlsx'), { timezone: 'Asia/Jakartaa' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
  })

  it('removes characters XML forbids, keeps edge whitespace, clips at 32 767 and cleans sheet names', async () => {
    const path = tempFile('safe.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('a[b]:c*d?e/f\\g and a very long name past 31 chars')
    const lone = 'x\ud800y'
    await sheet.addRow(['a\u0000b\u0008c\u001fd', '  padded  ', 'z'.repeat(40_000), lone, 'tab\there\nline'])
    const twin = book.addWorksheet('A[B]:C*D?E/F\\G AND A VERY LONG NAME PAST 31 CHARS')
    await twin.addRow([1])
    const result = await book.close()
    // A case-insensitive duplicate gets " (2)" and is cut so the whole name stays at Excel's 31 characters.
    const names = result.sheets.map((entry) => entry.name)
    assert.deepEqual(names, ['a-b--c-d-e-f-g and a very long ', 'A-B--C-D-E-F-G AND A VERY L (2)'])
    assert.ok(names.every((name) => name.length <= 31))
    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, ['abcd', '  padded  ', 'z'.repeat(32_767), 'xy', 'tab\there\nline'])
  })

  it('writes a header row, objects by key, styles that share one xf, and per-cell styles', async () => {
    const path = tempFile('styles.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Styled', {
      columns: [
        { key: 'name', header: 'Name' },
        { key: 'amount', header: 'Amount', style: { numFmt: '#,##0.00' } },
      ],
    })
    for (let index = 0; index < 1_000; index++) await sheet.addRow({ name: `n${index}`, amount: index * 1.5 })
    await sheet.addRow({ name: { value: 'total', style: { font: { bold: true } } }, amount: 1 })
    await book.close()
    await using archive = await ZipArchive.open(path).then((opened) => Object.assign(opened, { [Symbol.asyncDispose]: () => opened.close() }))
    const styles = await archive.text('xl/styles.xml')
    const xfCount = Number(/<cellXfs count="(\d+)"/.exec(styles)?.[1])
    // default + bold header + #,##0.00 column + bold cell: four, however many rows used them.
    assert.equal(xfCount, 4, styles)
    const rows = await rowsOf(path, { headers: 'raw' })
    assert.equal(rows.length, 1_001)
    assert.deepEqual(rows[0]!.values, { Name: 'n0', Amount: 0 })
  })

  it('gives each header cell its column headerStyle over the sheet headerStyle', { skip: openpyxlAvailable() ?? false }, async () => {
    const path = tempFile('header-colours.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Colours', {
      columns: [
        { key: 'a', header: 'Plain' },
        { key: 'b', header: 'Green', headerStyle: { fill: { color: '#C6EFCE' }, font: { bold: true, color: '#006100' } } },
      ],
    })
    await sheet.addRow({ a: 1, b: 2 })
    await book.close()
    const cells = openpyxl<{ a: [boolean, string | null]; b: [boolean, string | null]; fill: string }>(
      path,
      `ws = openpyxl.load_workbook(sys.argv[1]).active
print(json.dumps({'a': [ws['A1'].font.b, ws['A1'].font.color.rgb if ws['A1'].font.color else None], 'b': [ws['B1'].font.b, ws['B1'].font.color.rgb], 'fill': ws['B1'].fill.fgColor.rgb}))`,
    )
    assert.deepEqual(cells.a, [true, null], 'the sheet default: bold')
    assert.deepEqual(cells.b, [true, 'FF006100'])
    assert.equal(cells.fill, 'FFC6EFCE')
  })

  it('continues past the row limit on "Name (2)" with the header repeated, or throws FCT_E136', async () => {
    const path = tempFile('split.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Big', { rowLimit: 4, columns: [{ key: 'n', header: 'N' }] })
    for (let n = 1; n <= 7; n++) await sheet.addRow({ n })
    const result = await book.close()
    assert.deepEqual(result.sheets, [
      { name: 'Big', rows: 3 },
      { name: 'Big (2)', rows: 3 },
      { name: 'Big (3)', rows: 1 },
    ])
    assert.equal(result.rows, 7)
    const read = await rowsOf(path, { sheets: ['Big (2)'], headers: 'raw' })
    assert.deepEqual(read.map((row) => row.values), [{ N: 4 }, { N: 5 }, { N: 6 }])

    const strict = createWorkbook(tempFile('strict.xlsx'))
    const full = strict.addWorksheet('Full', { rowLimit: 2, maxRows: 'error' })
    await full.addRow([1])
    await full.addRow([2])
    await rejectsWith(full.addRow([3]), 'FCT_E136')
  })

  it('refuses a row after its sheet ended, a bad merge range, and more than 16 384 columns', async () => {
    const book = createWorkbook(tempFile('misuse.xlsx'))
    const first = book.addWorksheet('One')
    await first.addRow([1])
    book.addWorksheet('Two')
    await rejectsWith(first.addRow([2]), 'FCT_E136')
    assert.throws(() => first.mergeCells('A1-B2'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136')
    const wide = createWorkbook(tempFile('wide.xlsx'))
    await rejectsWith(wide.addWorksheet('Wide').addRow(Array.from({ length: 16_385 }, () => 1)), 'FCT_E136')
  })

  it('cancels with FCT_E133 at the next row and removes the partial file', async () => {
    const path = tempFile('cancel.xlsx')
    const controller = new AbortController()
    const book = createWorkbook(path, { signal: controller.signal })
    const sheet = book.addWorksheet('Rows')
    for (let n = 0; n < 50_000; n++) await sheet.addRow([n, `row ${n}`])
    controller.abort(new Error('the job was stopped'))
    await rejectsWith(sheet.addRow([0]), 'FCT_E133')
    await rejectsWith(book.close(), 'FCT_E133')
    await assert.rejects(stat(path), { code: 'ENOENT' })
  })

  it('waits for the output to drain: a slow consumer never makes the writer buffer the whole file', async () => {
    const output = new PassThrough({ highWaterMark: 16 * 1024 })
    const book = createWorkbook(output)
    const sheet = book.addWorksheet('Slow')
    let consumed = 0
    let maxBacklog = 0
    const consumer = (async () => {
      for await (const chunk of output) {
        consumed += (chunk as Buffer).byteLength
        maxBacklog = Math.max(maxBacklog, output.readableLength)
        await new Promise((resolve) => setImmediate(resolve))
      }
    })()
    for (let n = 0; n < 40_000; n++) await sheet.addRow([n, 'padding text so each row is about a hundred bytes long', n * 2])
    await book.close()
    await consumer
    assert.ok(consumed > 500_000, `wrote ${consumed} bytes`)
    assert.ok(maxBacklog <= 1024 * 1024, `the stream held at most ${maxBacklog} bytes waiting`)
  })

  it('writes ZIP64 records when an archive has more than 65 535 entries is not needed: one sheet per entry stays small', async () => {
    // The ZIP64 path is exercised in the zip tests; here a normal workbook must carry no ZIP64 record.
    const path = tempFile('plain.xlsx')
    const book = createWorkbook(path)
    await book.addWorksheet('S').addRow([1])
    await book.close()
    const bytes = await readFile(path)
    assert.equal(bytes.indexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06])), -1, 'no ZIP64 end record')
  })

  it('is read by openpyxl, an independent implementation, with the same values, formats and features', { skip: openpyxlAvailable() ?? false }, async () => {
    const path = tempFile('interop.xlsx')
    const book = createWorkbook(path, { timezone: 'Asia/Jakarta', properties: { title: 'Laporan', creator: 'Factoria' } })
    const sheet = book.addWorksheet('Laporan Stok', {
      freeze: { rows: 1 },
      autoFilter: true,
      tabColor: '#1F7A4D',
      columns: [
        { key: 'id', header: 'ID', width: 6 },
        { key: 'name', header: 'Nama Toko', width: 'auto' },
        { key: 'amount', header: 'Jumlah', style: { numFmt: '#,##0.00', alignment: { horizontal: 'right' } } },
        { key: 'at', header: 'Waktu' },
        { key: 'hidden', header: 'Internal', hidden: true },
      ],
    })
    await sheet.addRow({ id: 1, name: 'Toko <Utama> & "Cabang"', amount: 1_250_001.5, at: new Date('2026-11-06T00:00:00Z'), hidden: 'x' })
    await sheet.addRow({ id: 2, name: 'B', amount: -3, at: null, hidden: 'y' }, { height: 30 })
    sheet.mergeCells('A5:C5')
    await book.close()

    const seen = openpyxl<{ sheets: string[]; title: string; freeze: string; filter: string; merged: string[]; rows: unknown[][]; formats: string[]; widths: number[]; hidden: boolean; tab: string; height: number }>(
      path,
      `wb = openpyxl.load_workbook(sys.argv[1])
ws = wb.active
print(json.dumps({
  'sheets': wb.sheetnames, 'title': wb.properties.title, 'freeze': ws.freeze_panes, 'filter': ws.auto_filter.ref,
  'merged': [str(r) for r in ws.merged_cells.ranges],
  'rows': [[c if not hasattr(c, 'isoformat') else c.isoformat() for c in r] for r in ws.iter_rows(min_row=1, max_row=3, max_col=4, values_only=True)],
  'formats': [ws['C2'].number_format, ws['D2'].number_format],
  'widths': [ws.column_dimensions['A'].width, ws.column_dimensions['B'].width],
  'hidden': ws.column_dimensions['E'].hidden, 'tab': ws.sheet_properties.tabColor.rgb, 'height': ws.row_dimensions[3].height,
}))`,
    )
    assert.deepEqual(seen.sheets, ['Laporan Stok'])
    assert.equal(seen.title, 'Laporan')
    assert.equal(seen.freeze, 'A2')
    assert.equal(seen.filter, 'A1:E3')
    assert.deepEqual(seen.merged, ['A5:C5'])
    assert.deepEqual(seen.rows, [
      ['ID', 'Nama Toko', 'Jumlah', 'Waktu'],
      [1, 'Toko <Utama> & "Cabang"', 1_250_001.5, '2026-11-06T07:00:00'],
      [2, 'B', -3, null],
    ])
    assert.deepEqual(seen.formats, ['#,##0.00', 'yyyy-mm-dd hh:mm:ss'])
    assert.equal(seen.widths[0], 6)
    assert.ok(seen.widths[1]! >= 'Toko <Utama> & "Cabang"'.length, `auto width ${seen.widths[1]}`)
    assert.equal(seen.hidden, true)
    assert.equal(seen.tab, 'FF1F7A4D')
    assert.equal(seen.height, 30)
  })
})
