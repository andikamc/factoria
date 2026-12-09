import assert from 'node:assert/strict'
import { createWriteStream } from '@factoria-js/support/fs'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import {
  ZipArchive,
  ZipWriter,
  createWorkbook,
  imageExtensionFromUrl,
  phpNumber,
  previewWorkbook,
  readCellStyles,
  readWorkbook,
  validateWorkbook,
} from '../src/index.ts'
import type { SheetRow } from '../src/index.ts'
import { cleanup, pngBytes, tempFile } from './helpers.ts'

after(cleanup)

const rowsOf = async (path: string, options: Parameters<typeof readWorkbook>[1] = {}): Promise<SheetRow[]> => {
  const rows: SheetRow[] = []
  for await (const row of readWorkbook(path, options)) rows.push(row)
  return rows
}

const expectBadColour = (fn: () => unknown, optionPart: string, value: string): void => {
  assert.throws(
    fn,
    (error: unknown) =>
      isFactoriaError(error) &&
      error.code === 'FCT_E136' &&
      error.message.includes(optionPart) &&
      error.message.includes(value),
  )
}

describe('out-of-range date serials', () => {
  it('returns the raw number (or phpNumber in php mode) instead of Invalid Date or RangeError', async () => {
    const path = tempFile('out-of-range-dates.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Dates')
    await sheet.addRow([
      { value: 1e12, style: { numFmt: 'yyyy-mm-dd' } },
      { value: -1e12, style: { numFmt: 14 } },
      { value: new Date('2026-11-26T00:00:00Z'), style: { numFmt: 'yyyy-mm-dd' } },
    ])
    await book.close()

    const [valueRow] = await rowsOf(path)
    assert.deepEqual(valueRow!.values, [1e12, -1e12, new Date('2026-11-26T00:00:00Z')])

    const [phpRow] = await rowsOf(path, { values: 'php' })
    assert.deepEqual(phpRow!.values, [phpNumber(1e12), phpNumber(-1e12), '2026-11-26'])
  })

  it('handles out-of-range date serials in date1904 mode too', async () => {
    const path = tempFile('out-of-range-1904.xlsx')
    const book = createWorkbook(path, { date1904: true })
    const sheet = book.addWorksheet('Dates1904')
    await sheet.addRow([
      { value: 1e12, style: { numFmt: 22 } },
      Temporal.PlainDate.from('2026-02-28'),
    ])
    await book.close()

    const [valueRow] = await rowsOf(path)
    assert.deepEqual(valueRow!.values, [1e12, new Date('2026-02-28T00:00:00Z')])

    const [phpRow] = await rowsOf(path, { values: 'php' })
    assert.deepEqual(phpRow!.values, [phpNumber(1e12), '2026-02-28'])
  })
})

describe('colour validation', () => {
  it('accepts #RRGGBB, RRGGBB and AARRGGBB case-insensitively and normalises to AARRGGBB', async () => {
    const path = tempFile('valid-colours.xlsx')
    const book = createWorkbook(path, {
      linkStyle: { font: { color: '0563c1', underline: true } },
    })
    const sheet = book.addWorksheet('Colours', {
      tabColor: '1f7a4d',
      columns: [
        { key: 'a', header: 'A', style: { fill: { color: '#aabbcc' } } },
        { key: 'b', header: 'B', style: { border: { top: { style: 'thin', color: '80112233' } } } },
      ],
    })
    await sheet.addRow({ a: 'hi', b: { text: 'Link', hyperlink: 'https://example.com' } })
    await book.close()

    const styles = await readCellStyles(path)
    const a2 = styles.find((cell) => cell.ref === 'A2')
    const b2 = styles.find((cell) => cell.ref === 'B2')
    assert.equal(a2?.fill, 'FFAABBCC')
    assert.equal(b2?.color, 'FF0563C1')

    const archive = await ZipArchive.open(path)
    try {
      const sheetXml = await archive.text('xl/worksheets/sheet1.xml')
      assert.ok(sheetXml.includes('<tabColor rgb="FF1F7A4D"/>'))
      const stylesXml = await archive.text('xl/styles.xml')
      assert.ok(stylesXml.includes('<color rgb="80112233"/>'))
    } finally {
      await archive.close()
    }
  })

  it('throws FCT_E136 naming option and value on invalid colours', async () => {
    expectBadColour(() => createWorkbook(tempFile('bad-link.xlsx'), { linkStyle: { font: { color: 'blue' } } }), 'linkStyle.font.color', 'blue')
    expectBadColour(() => createWorkbook(tempFile('bad-tab.xlsx')).addWorksheet('S', { tabColor: 'red' }), 'tabColor', 'red')
    expectBadColour(() => createWorkbook(tempFile('bad-hdr.xlsx')).addWorksheet('S', { headerStyle: { fill: { color: '#123' } } }), 'headerStyle.fill.color', '#123')
    expectBadColour(() => createWorkbook(tempFile('bad-col.xlsx')).addWorksheet('S', { columns: [{ key: 'a', style: { border: { bottom: { style: 'thin', color: '#GGGGGG' } } } }] }), 'columns.style.border.bottom.color', '#GGGGGG')

    const book = createWorkbook(tempFile('bad-cell.xlsx'))
    const sheet = book.addWorksheet('S')
    await assert.rejects(
      sheet.addRow([{ value: 'x', style: { font: { color: '#12345678' } } }]),
      (error: unknown) =>
        isFactoriaError(error) &&
        error.code === 'FCT_E136' &&
        error.message.includes('font.color') &&
        error.message.includes('#12345678'),
    )
  })
})

describe('long links and linkStyle', () => {
  it('writes long links (> 255 URL or text) as plain strings instead of broken HYPERLINK formulas', async () => {
    const path = tempFile('long-links.xlsx')
    const url255 = `https://example.com/${'a'.repeat(255 - 'https://example.com/'.length)}`
    const url256 = `${url255}b`
    const text256 = 't'.repeat(256)

    const book = createWorkbook(path, {
      linkStyle: { font: { color: '#0563C1', underline: true } },
    })
    const sheet = book.addWorksheet('Links')
    await sheet.addRow([
      { text: 'ok255', hyperlink: url255 },
      { text: 'longUrl', hyperlink: url256 },
      { text: text256, hyperlink: 'https://example.com/short' },
      'plain',
    ])
    await book.close()

    const archive = await ZipArchive.open(path)
    try {
      const sheetXml = await archive.text('xl/worksheets/sheet1.xml')
      assert.ok(sheetXml.includes(`<f>HYPERLINK("${url255}","ok255")</f>`))
      assert.equal(sheetXml.includes(url256), false)
      assert.ok(sheetXml.includes('<c r="B1" t="inlineStr"><is><t>longUrl</t></is></c>'))
      assert.ok(sheetXml.includes(`<c r="C1" t="inlineStr"><is><t>${text256}</t></is></c>`))
    } finally {
      await archive.close()
    }

    const styles = await readCellStyles(path)
    const byRef = new Map(styles.map((cell) => [cell.ref, cell]))
    assert.equal(byRef.get('A1')?.color, 'FF0563C1')
    assert.equal(byRef.get('B1')?.color, undefined)
    assert.equal(byRef.get('C1')?.color, undefined)
    assert.equal(byRef.get('D1')?.color, undefined)

    const [row] = await rowsOf(path)
    assert.deepEqual(row!.values, ['ok255', 'longUrl', text256, 'plain'])
  })

  it('keeps link cells unstyled by default and lets cell styles override linkStyle', async () => {
    const defaultPath = tempFile('default-links.xlsx')
    const defaultBook = createWorkbook(defaultPath)
    await defaultBook.addWorksheet('S').addRow([{ text: 'site', hyperlink: 'https://example.com' }])
    await defaultBook.close()
    assert.deepEqual(await readCellStyles(defaultPath), [{ ref: 'A1' }])

    const styledPath = tempFile('override-links.xlsx')
    const styledBook = createWorkbook(styledPath, {
      linkStyle: { font: { color: '#0563C1', underline: true } },
    })
    await styledBook.addWorksheet('S').addRow([
      { text: 'default', hyperlink: 'https://example.com' },
      { value: { text: 'override', hyperlink: 'https://example.com' }, style: { font: { color: '#FF0000', bold: true } } },
    ])
    await styledBook.close()
    const styles = await readCellStyles(styledPath)
    assert.equal(styles.find((cell) => cell.ref === 'A1')?.color, 'FF0563C1')
    assert.equal(styles.find((cell) => cell.ref === 'B1')?.color, 'FFFF0000')
    assert.equal(styles.find((cell) => cell.ref === 'B1')?.bold, true)
  })
})

describe('imageExtensionFromUrl', () => {
  it('extracts jpg, png, gif and webp from URLs and data URIs, ignoring queries and fragments', () => {
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/a.jpg'), 'jpg')
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/a.JPEG?w=200&ext=.png#top.gif'), 'jpg')
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/a.PNG?v=1'), 'png')
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/dir/anim.gif#frame'), 'gif')
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/pic.webp'), 'webp')
    assert.equal(imageExtensionFromUrl('/relative/path/photo.jpeg?x=1'), 'jpg')
    assert.equal(imageExtensionFromUrl('data:image/jpeg;base64,/9j/4AAQ'), 'jpg')
    assert.equal(imageExtensionFromUrl('data:image/jpg;base64,AAA='), 'jpg')
    assert.equal(imageExtensionFromUrl('DATA:IMAGE/PNG;base64,iVBOR'), 'png')
    assert.equal(imageExtensionFromUrl('data:image/gif,GIF89a'), 'gif')
    assert.equal(imageExtensionFromUrl('data:image/webp;base64,UklGR'), 'webp')

    assert.equal(imageExtensionFromUrl('data:image/svg+xml;utf8,<svg/>'), undefined)
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/a.svg'), undefined)
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/no-extension'), undefined)
    assert.equal(imageExtensionFromUrl('https://example.png'), undefined)
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/photo.png/'), undefined)
    assert.equal(imageExtensionFromUrl('mailto:user@a.png'), undefined)
    assert.equal(imageExtensionFromUrl(''), undefined)
  })
})

describe('previewWorkbook', () => {
  it('returns bounded sheet names and string rows with truncated flags', async () => {
    const path = tempFile('preview.xlsx')
    const book = createWorkbook(path)
    const s1 = book.addWorksheet('First')
    await s1.addRow(['Header', null, 'LongText', 'Date', 'Flag'])
    await s1.addRow([1, 'abcdefghij', Temporal.PlainDate.from('2026-11-26'), true, 'tail'])
    await s1.addRow([2, 'row3', Temporal.PlainDateTime.from('2026-11-26T09:10:11'), false, null])
    const s2 = book.addWorksheet('Second')
    await s2.addRow(['only-one'])
    const s3 = book.addWorksheet('Third')
    await s3.addRow(['skipped-by-maxSheets'])
    await book.close()

    const preview = await previewWorkbook(path, { maxSheets: 2, maxRows: 2, maxCellChars: 6 })
    assert.deepEqual(preview, {
      sheets: [
        {
          name: 'First',
          rows: [
            ['Header', '', 'LongTe', 'Date', 'Flag'],
            ['1', 'abcdef', '2026-1', 'true', 'tail'],
          ],
          truncated: true,
        },
        {
          name: 'Second',
          rows: [['only-o']],
          truncated: false,
        },
      ],
      sheetCount: 3,
    })
  })

  it('never opens media parts when previewing a workbook with pictures', async () => {
    const path = tempFile('preview-media.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Photos')
    await sheet.addRow(['Store', 'Photo'])
    await sheet.addRow(['A', { picture: { bytes: pngBytes(20, 20) }, text: 'Lihat' }])
    await book.close()

    // Copy the workbook and inject a zip-bomb-ratio xl/media/bomb.bin that would throw FCT_E134 if inflated.
    const crafted = tempFile('preview-media-bomb.xlsx')
    const src = await ZipArchive.open(path)
    const dst = new ZipWriter(createWriteStream(crafted))
    try {
      for (const entry of src.entries) await dst.copyEntry(entry.name, await src.raw(entry.name))
      await dst.text('xl/media/bomb.bin', '0'.repeat(10 * 1024 * 1024))
      await dst.close()
    } finally {
      await src.close()
    }

    const preview = await previewWorkbook(crafted)
    assert.deepEqual(preview, {
      sheets: [
        {
          name: 'Photos',
          rows: [
            ['Store', 'Photo'],
            ['A', 'Lihat'],
          ],
          truncated: false,
        },
      ],
      sheetCount: 1,
    })
  })

  it('validates a workbook created with the batch 3 options', async () => {
    const path = tempFile('batch3-valid.xlsx')
    const book = createWorkbook(path, {
      linkStyle: { font: { color: '#0563c1', underline: true } },
    })
    const sheet = book.addWorksheet('Batch3', {
      tabColor: '1f7a4d',
      columns: [
        { key: 'auto', header: 'Auto', as: 'auto' },
        { key: 'link', header: 'Link' },
        { key: 'weirdDate', header: 'WeirdDate', style: { numFmt: 'yyyy-mm-dd' } },
      ],
    })
    await sheet.addRow({
      auto: '42',
      link: { text: 'Open', hyperlink: 'https://example.com' },
      weirdDate: 1e12,
    })
    await sheet.addRow({
      auto: '2026-11-26',
      link: { text: 'Too Long', hyperlink: `https://example.com/${'x'.repeat(260)}` },
      weirdDate: 46000,
    })
    await book.close()

    const validation = await validateWorkbook(path)
    assert.deepEqual(validation, { ok: true, issues: [] })
  })
})
