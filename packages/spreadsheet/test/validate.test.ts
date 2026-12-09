import assert from 'node:assert/strict'
import { createWriteStream } from '@factoria-js/support/fs'
import { writeFile } from '@factoria-js/support/fs/promises'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createWorkbook, validateWorkbook, ZipArchive, ZipWriter } from '../src/index.ts'
import { cleanup, pngBytes, tempFile } from './helpers.ts'

after(cleanup)

/**
 * Copies every entry of `source` into a new archive at a temp path, replacing the entries named in `replace`
 * with the text given for them (or dropping them when the text is `null`).
 */
const rewrite = async (source: string, replace: Record<string, string | null> = {}): Promise<string> => {
  const path = tempFile('broken.xlsx')
  const archive = await ZipArchive.open(source)
  const zip = new ZipWriter(createWriteStream(path))
  try {
    for (const entry of archive.entries) {
      if (entry.name in replace) {
        const text = replace[entry.name]
        if (text === null || text === undefined) continue
        await zip.text(entry.name, text)
      } else {
        await zip.copyEntry(entry.name, await archive.raw(entry.name))
      }
    }
    for (const name of Object.keys(replace)) {
      if (!archive.has(name) && replace[name] !== null) await zip.text(name, replace[name]!)
    }
  } finally {
    await archive.close()
  }
  await zip.close()
  return path
}

/** The text of one part of the archive at `path`. */
const partText = async (path: string, name: string): Promise<string> => {
  const archive = await ZipArchive.open(path)
  try {
    return await archive.text(name)
  } finally {
    await archive.close()
  }
}

/** A small valid workbook: two sheets, styles, a defined name and a relationship chain. */
const validWorkbook = async (): Promise<string> => {
  const path = tempFile('valid.xlsx')
  const book = createWorkbook(path)
  const first = book.addWorksheet('Data', { columns: [{ header: 'Name' }, { header: 'Amount' }] })
  await first.addRow(['Ada', 12])
  await first.addRow(['Grace', 30])
  const second = book.addWorksheet('Summary', { columns: [{ header: 'Total' }], print: { repeatHeader: true } })
  await second.addRow([42])
  await book.close()
  return path
}

/** The issues of `path` for one rule. */
const firing = async (path: string, rule: string): Promise<readonly { part: string; rule: string; message: string }[]> => {
  const result = await validateWorkbook(path)
  return result.issues.filter((issue) => issue.rule === rule)
}

describe('validateWorkbook on a valid workbook', () => {
  it('reports ok with no issues for a workbook the package wrote', async () => {
    const result = await validateWorkbook(await validWorkbook())
    assert.deepEqual(result, { ok: true, issues: [] })
  })

  it('throws FCT_E135 for a file that is not a ZIP at all', async () => {
    const path = tempFile('not-a-zip.xlsx')
    await writeFile(path, 'this is plain text, not an archive')
    await assert.rejects(validateWorkbook(path), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E135')
  })
})

describe('validateWorkbook rules', () => {
  it('content-types: a part with no content type fires', async () => {
    const source = await validWorkbook()
    const contentTypes = await partText(source, '[Content_Types].xml')
    // Sheet 1 is covered only by its Override; with that Override and the xml Default both gone, nothing types it.
    const path = await rewrite(source, {
      '[Content_Types].xml': contentTypes
        .replace('<Default Extension="xml" ContentType="application/xml"/>', '')
        .replace(/<Override PartName="\/xl\/worksheets\/sheet1\.xml"[^>]*\/>/, ''),
    })
    const issues = await firing(path, 'content-types')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/worksheets/sheet1.xml')
  })

  it('content-types: an Override that names a missing part fires', async () => {
    const source = await validWorkbook()
    const contentTypes = await partText(source, '[Content_Types].xml')
    const path = await rewrite(source, {
      '[Content_Types].xml': contentTypes.replace('</Types>', '<Override PartName="/xl/ghost.xml" ContentType="application/xml"/></Types>'),
    })
    const issues = await firing(path, 'content-types')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, '[Content_Types].xml')
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('relationship-target: a relationship to a missing part fires', async () => {
    const source = await validWorkbook()
    const rels = await partText(source, 'xl/_rels/workbook.xml.rels')
    const path = await rewrite(source, {
      'xl/_rels/workbook.xml.rels': rels.replace('</Relationships>', '<Relationship Id="rIdX" Type="http://example.test/t" Target="worksheets/missing.xml"/></Relationships>'),
    })
    const issues = await firing(path, 'relationship-target')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/_rels/workbook.xml.rels')
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('relationship-target: an external target is not checked', async () => {
    const source = await validWorkbook()
    const rels = await partText(source, 'xl/_rels/workbook.xml.rels')
    const path = await rewrite(source, {
      'xl/_rels/workbook.xml.rels': rels.replace('</Relationships>', '<Relationship Id="rIdE" Type="http://example.test/t" Target="https://example.test/x" TargetMode="External"/></Relationships>'),
    })
    assert.deepEqual(await firing(path, 'relationship-target'), [])
  })

  it('sheet-order: a child that the schema puts earlier fires', async () => {
    const source = await validWorkbook()
    const sheet = await partText(source, 'xl/worksheets/sheet1.xml')
    const pageMargins = sheet.match(/<pageMargins[^>]*\/>/)![0]
    const broken = sheet.replace(pageMargins, '').replace('<sheetData', `${pageMargins}<sheetData`)
    const path = await rewrite(source, { 'xl/worksheets/sheet1.xml': broken })
    const issues = await firing(path, 'sheet-order')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/worksheets/sheet1.xml')
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('sheet-order: a repeated element fires', async () => {
    const source = await validWorkbook()
    const sheet = await partText(source, 'xl/worksheets/sheet1.xml')
    const path = await rewrite(source, { 'xl/worksheets/sheet1.xml': sheet.replace('<sheetData', '<sheetData/><sheetData') })
    assert.equal((await firing(path, 'sheet-order')).length, 1)
  })

  it('sheet-names: a duplicate name that differs only in case fires', async () => {
    const source = await validWorkbook()
    const workbook = await partText(source, 'xl/workbook.xml')
    const path = await rewrite(source, { 'xl/workbook.xml': workbook.replace('name="Summary"', 'name="DATA"') })
    const issues = await firing(path, 'sheet-names')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/workbook.xml')
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('sheet-names: a name with a forbidden character fires', async () => {
    const source = await validWorkbook()
    const workbook = await partText(source, 'xl/workbook.xml')
    const path = await rewrite(source, { 'xl/workbook.xml': workbook.replace('name="Summary"', 'name="Sum/mary"') })
    const issues = await firing(path, 'sheet-names')
    assert.equal(issues.length, 1)
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('sheet-names: a name over 31 characters fires', async () => {
    const source = await validWorkbook()
    const workbook = await partText(source, 'xl/workbook.xml')
    const path = await rewrite(source, { 'xl/workbook.xml': workbook.replace('name="Summary"', `name="${'x'.repeat(32)}"`) })
    const issues = await firing(path, 'sheet-names')
    assert.equal(issues.length, 1)
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('defined-names: a localSheetId past the last sheet fires', async () => {
    const source = await validWorkbook()
    const workbook = await partText(source, 'xl/workbook.xml')
    const path = await rewrite(source, { 'xl/workbook.xml': workbook.replace('localSheetId="1"', 'localSheetId="7"') })
    const issues = await firing(path, 'defined-names')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/workbook.xml')
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('defined-names: the same name twice in one scope fires', async () => {
    const source = await validWorkbook()
    const workbook = await partText(source, 'xl/workbook.xml')
    const duplicate = workbook.match(/<definedName [^>]*localSheetId="1"[^>]*>[^<]*<\/definedName>/)![0]
    const path = await rewrite(source, { 'xl/workbook.xml': workbook.replace('</definedNames>', `${duplicate}</definedNames>`) })
    const issues = await firing(path, 'defined-names')
    assert.equal(issues.length, 1)
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('cell-refs: a row number that does not increase fires', async () => {
    const source = await validWorkbook()
    const sheet = await partText(source, 'xl/worksheets/sheet1.xml')
    // Row 3 becomes row 2 with its cells renamed too, so only the row order breaks.
    const path = await rewrite(source, {
      'xl/worksheets/sheet1.xml': sheet.replace('<row r="3"', '<row r="2"').replace('<c r="A3"', '<c r="A2"').replace('<c r="B3"', '<c r="B2"'),
    })
    const issues = await firing(path, 'cell-refs')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/worksheets/sheet1.xml')
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('cell-refs: a cell in a row other than its row fires', async () => {
    const source = await validWorkbook()
    const sheet = await partText(source, 'xl/worksheets/sheet1.xml')
    const path = await rewrite(source, { 'xl/worksheets/sheet1.xml': sheet.replace('<c r="A2"', '<c r="A3"') })
    const issues = await firing(path, 'cell-refs')
    assert.equal(issues.length, 1)
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('cell-refs: cells that do not increase by column fire', async () => {
    const source = await validWorkbook()
    const sheet = await partText(source, 'xl/worksheets/sheet1.xml')
    const path = await rewrite(source, { 'xl/worksheets/sheet1.xml': sheet.replace('<c r="B2"', '<c r="A2"') })
    const issues = await firing(path, 'cell-refs')
    assert.equal(issues.length, 1)
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('styles: a style index past cellXfs fires', async () => {
    const source = await validWorkbook()
    const sheet = await partText(source, 'xl/worksheets/sheet1.xml')
    const path = await rewrite(source, { 'xl/worksheets/sheet1.xml': sheet.replace('<c r="B2"', '<c r="B2" s="999"') })
    const issues = await firing(path, 'styles')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/worksheets/sheet1.xml')
    assert.equal((await validateWorkbook(path)).issues.length, 1)
  })

  it('a sheet part dropped from the archive is reported as a missing relationship target', async () => {
    const source = await validWorkbook()
    const path = await rewrite(source, { 'xl/worksheets/sheet2.xml': null })
    const issues = await firing(path, 'relationship-target')
    assert.equal(issues.length, 1)
    assert.equal(issues[0]!.part, 'xl/_rels/workbook.xml.rels')
  })
})

describe('validateWorkbook on the package output', () => {
  it('a workbook with pictures, print setup, merges, autoFilter and two sheets passes', async () => {
    const picture = tempFile('picture.png')
    await writeFile(picture, pngBytes(40, 30))
    const path = tempFile('full.xlsx')
    const book = createWorkbook(path)
    const first = book.addWorksheet('Pictures', {
      columns: [{ header: 'Name', width: 'auto' }, { header: 'Photo' }],
      autoFilter: true,
      print: { orientation: 'landscape', paperSize: 'a4', fitToWidth: 1, fitToHeight: 1, repeatHeader: true },
    })
    await first.addRow(['Ada', { picture: { path: picture } }])
    await first.addRow(['Grace', { picture: { bytes: pngBytes(20, 20, 0x40) } }])
    first.mergeCells('A4:B4')
    await first.addRow(['Total', 2])
    const second = book.addWorksheet('Notes', { columns: [{ header: 'Note' }], tabColor: '#FF0000' })
    await second.addRow(['ok'])
    await book.close()

    const result = await validateWorkbook(path)
    assert.deepEqual(result, { ok: true, issues: [] })
  })
})
