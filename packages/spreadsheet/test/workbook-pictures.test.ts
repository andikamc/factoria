import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from '@factoria-js/support/fs'
import { mkdir, readFile, readdir, writeFile } from '@factoria-js/support/fs/promises'
import { dirname } from 'node:path'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { ZipArchive, createWorkbook, readWorkbook } from '../src/index.ts'
import type { SheetRow } from '../src/index.ts'
import { cleanup, openpyxl, openpyxlAvailable, openpyxlPicturesAvailable, pngBytes, tempFile } from './helpers.ts'

after(cleanup)

const python = spawnSync('python3', ['--version']).status === 0 ? false : 'python3 is not installed'

const columns = [
  { key: 'store', header: 'Toko' },
  { key: 'photo', header: 'Foto', width: 11 },
]

/** A fresh spool directory for one test, so the spool can be inspected afterwards. */
const spoolFor = async (): Promise<string> => {
  const directory = dirname(tempFile('spool'))
  const spoolDir = `${directory}/spool`
  await mkdir(spoolDir, { recursive: true })
  return spoolDir
}

const pictureFile = async (width: number, height: number, shade?: number): Promise<string> => {
  const path = tempFile(`picture-${width}x${height}-${shade ?? 'default'}.png`)
  await writeFile(path, pngBytes(width, height, shade))
  return path
}

const rowsOf = async (path: string): Promise<SheetRow[]> => {
  const rows: SheetRow[] = []
  for await (const row of readWorkbook(path)) rows.push(row)
  return rows
}

const entryNames = async (path: string): Promise<string[]> => {
  const archive = await ZipArchive.open(path)
  try {
    return archive.entries.map((entry) => entry.name)
  } finally {
    await archive.close()
  }
}

const readEntry = async (path: string, name: string): Promise<string> => {
  const archive = await ZipArchive.open(path)
  try {
    return await archive.text(name)
  } finally {
    await archive.close()
  }
}

const pythonCheck = `import sys, zipfile, xml.dom.minidom
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
for name in z.namelist():
    if name.endswith('.xml') or name.endswith('.rels'):
        xml.dom.minidom.parseString(z.read(name))
print('ok')
`

describe('workbook pictures', () => {
  it('places one picture from a file with its link, height and drawing parts', async () => {
    const spoolDir = await spoolFor()
    const path = tempFile('one.xlsx')
    const picture = await pictureFile(160, 120)
    const book = createWorkbook(path, { pictures: { spoolDir, maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Kunjungan', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: { path: picture }, link: 'https://cdn.example/1.png', text: 'Lihat foto' } })
    const result = await book.close()

    const pngLength = (await readFile(picture)).length
    assert.deepEqual(result.pictures, { requested: 1, placed: 1, failed: 0, skipped: 0, distinct: 1, bytes: pngLength })

    const sheetXml = await readEntry(path, 'xl/worksheets/sheet1.xml')
    assert.ok(sheetXml.includes('<row r="2" ht="51" customHeight="1">'))
    assert.ok(sheetXml.includes('HYPERLINK("https://cdn.example/1.png","Lihat foto")'))
    assert.ok(sheetXml.includes('<drawing r:id="rId1"/></worksheet>'))

    const contentTypes = await readEntry(path, '[Content_Types].xml')
    assert.ok(contentTypes.includes('<Default Extension="png" ContentType="image/png"/>'))
    assert.ok(contentTypes.includes('PartName="/xl/drawings/drawing1.xml"'))

    const drawing = await readEntry(path, 'xl/drawings/drawing1.xml')
    assert.ok(drawing.includes('<xdr:col>1</xdr:col>'))
    assert.ok(drawing.includes('<xdr:row>1</xdr:row>'))

    const rows = await rowsOf(path)
    assert.ok(rows.some((row) => Object.values(row.values).includes('A')), 'the data row with store A is still read')
  })

  it('writes no picture parts when no cell holds a picture', async () => {
    const path = tempFile('none.xlsx')
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor() } })
    const sheet = book.addWorksheet('Tanpa', { columns })
    await sheet.addRow({ store: 'A', photo: 'no picture here' })
    const result = await book.close()

    assert.equal('pictures' in result, false)
    const names = await entryNames(path)
    assert.equal(names.some((name) => name.startsWith('xl/drawings/') || name.startsWith('xl/media/')), false)
    assert.equal((await readEntry(path, 'xl/worksheets/sheet1.xml')).includes('<drawing'), false)
  })

  it('never makes addRow wait for a picture (SPR-P02)', async () => {
    const spoolDir = await spoolFor()
    const path = tempFile('deferred.xlsx')
    const deferred = Promise.withResolvers<{ path: string; key: string }>()
    const book = createWorkbook(path, { pictures: { spoolDir, maxBytes: 1024 * 1024, maxCount: 5000 } })
    const sheet = book.addWorksheet('Lambat', { columns })
    for (let index = 0; index < 2000; index++) {
      await sheet.addRow({ store: `S${index}`, photo: { picture: deferred.promise, link: 'https://cdn.example/x.png' } })
    }
    deferred.resolve({ path: await pictureFile(40, 40), key: 'x' })
    const result = await book.close()

    assert.equal(result.pictures?.placed, 2000)
    assert.equal(result.pictures?.distinct, 1)
    const media = (await entryNames(path)).filter((name) => name.startsWith('xl/media/'))
    assert.equal(media.length, 1)
  })

  it('splits a sheet and repeats the drawing on the continuation sheet (SPR-P08)', async () => {
    const path = tempFile('split.xlsx')
    const photo = await pictureFile(30, 30)
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Kunjungan', { columns, rowLimit: 3 })
    for (let index = 0; index < 3; index++) await sheet.addRow({ store: `S${index}`, photo: { picture: { path: photo } } })
    await book.close()

    const names = await entryNames(path)
    assert.ok(names.includes('xl/worksheets/sheet2.xml'))
    const drawing2 = await readEntry(path, 'xl/drawings/drawing2.xml')
    assert.ok(drawing2.includes('<xdr:row>1</xdr:row>'))
    assert.ok((await readEntry(path, 'xl/worksheets/sheet2.xml')).includes('<drawing r:id="rId1"/>'))
    assert.equal(names.filter((name) => name.startsWith('xl/media/')).length, 1)
  })

  it('does not raise an unhandled rejection for a picture that rejects before its row is written', async () => {
    const path = tempFile('reject.xlsx')
    const autoColumns = [
      { key: 'store', header: 'Toko', width: 'auto' as const },
      { key: 'photo', header: 'Foto' },
    ]
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Gagal', { columns: autoColumns })
    await sheet.addRow({ store: 'A', photo: { picture: Promise.reject(new Error('host down')), link: 'https://cdn.example/1.png' } })
    await new Promise((resolve) => setImmediate(resolve))
    const result = await book.close()

    assert.equal(result.pictures?.failed, 1)
    assert.equal(result.pictures?.placed, 0)
    assert.ok((await readEntry(path, 'xl/worksheets/sheet1.xml')).includes('HYPERLINK('))
  })

  it("throws FCT_E136 with meta.limit 'maxCount' in error mode and leaves no output or spool", async () => {
    const spoolDir = await spoolFor()
    const path = tempFile('limit.xlsx')
    const picture = await pictureFile(20, 20)
    const book = createWorkbook(path, { pictures: { spoolDir, maxBytes: 1024 * 1024, maxCount: 1, onLimit: 'error' } })
    const sheet = book.addWorksheet('Batas', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: { path: picture } } })
    await assert.rejects(sheet.addRow({ store: 'B', photo: { picture: { path: picture } } }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136' && (error.meta as { limit?: string }).limit === 'maxCount')
    assert.equal(existsSync(path), false)
    assert.deepEqual(await readdir(spoolDir), [])
  })

  it("cancels pending pictures with FCT_E133 and removes the output and spool", async () => {
    const spoolDir = await spoolFor()
    const path = tempFile('cancel.xlsx')
    const controller = new AbortController()
    const book = createWorkbook(path, { signal: controller.signal, pictures: { spoolDir, maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Batal', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: new Promise(() => {}) } })
    await sheet.addRow({ store: 'B', photo: { picture: { bytes: pngBytes(20, 20) } } })
    const closing = book.close()
    setTimeout(() => controller.abort(), 20)
    await assert.rejects(closing, (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E133')
    assert.equal(existsSync(path), false)
    assert.deepEqual(await readdir(spoolDir), [])
  })

  it('lets an explicit row height win over the picture height', async () => {
    const path = tempFile('height.xlsx')
    const picture = await pictureFile(160, 120)
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Tinggi', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: { path: picture } } }, { height: 20 })
    await book.close()

    assert.ok((await readEntry(path, 'xl/worksheets/sheet1.xml')).includes('<row r="2" ht="20" customHeight="1">'))
  })

  it('writes a text cell when there is no link, and no cell when there is neither link nor text', async () => {
    const path = tempFile('nolink.xlsx')
    const picture = await pictureFile(30, 30)
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Tanpa Tautan', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: { path: picture }, text: 'foto' } })
    await sheet.addRow({ store: 'B', photo: { picture: { path: picture } } })
    const result = await book.close()

    assert.equal(result.pictures?.placed, 2)
    const sheetXml = await readEntry(path, 'xl/worksheets/sheet1.xml')
    assert.ok(sheetXml.includes('foto'))
    assert.equal(sheetXml.includes('HYPERLINK('), false)
    assert.equal(sheetXml.includes('<c r="B3"'), false)
  })

  it('writes a Python-readable archive that passes testzip and parses every XML part', { skip: python }, async () => {
    const path = tempFile('python.xlsx')
    const picture = await pictureFile(160, 120)
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Python', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: { path: picture }, link: 'https://cdn.example/1.png', text: 'Lihat foto' } })
    await book.close()

    const result = spawnSync('python3', ['-c', pythonCheck, path], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'ok')
  })

  it('is loaded by openpyxl with each anchor on its cell', { skip: openpyxlPicturesAvailable() ?? openpyxlAvailable() ?? false }, async () => {
    const path = tempFile('openpyxl.xlsx')
    const first = await pictureFile(40, 40, 0x10)
    const second = await pictureFile(40, 40, 0x20)
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Gambar', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: { path: first } } })
    await sheet.addRow({ store: 'B', photo: { picture: { path: second } } })
    await sheet.addRow({ store: 'C', photo: { picture: { path: first } } })
    await book.close()

    const report = openpyxl<{ count: number; anchors: [number, number][] }>(
      path,
      `wb = openpyxl.load_workbook(sys.argv[1])
ws = wb['Gambar']
anchors = [(img.anchor._from.row, img.anchor._from.col) for img in ws._images]
print(json.dumps({'count': len(ws._images), 'anchors': anchors}))`,
    )
    assert.equal(report.count, 3)
    assert.deepEqual(report.anchors.map(([row]) => row).toSorted((a, b) => a - b), [1, 2, 3])
    assert.ok(report.anchors.every(([, col]) => col === 1))
  })

  it('places a styled picture cell with its style on the cell', async () => {
    const path = tempFile('styled.xlsx')
    const picture = await pictureFile(30, 30)
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Gaya', { columns })
    await sheet.addRow({ store: 'A', photo: { value: { picture: { path: picture }, link: 'https://cdn.example/1.png' }, style: { font: { bold: true } } } })
    const result = await book.close()

    assert.equal(result.pictures?.placed, 1)
    assert.ok((await readEntry(path, 'xl/worksheets/sheet1.xml')).includes('<c r="B2" s="'))
  })

  it('makes a linked picture clickable and keeps the cell link', async () => {
    const path = tempFile('clickable.xlsx')
    const picture = await pictureFile(160, 120)
    const book = createWorkbook(path, { pictures: { spoolDir: await spoolFor(), maxBytes: 1024 * 1024 } })
    const sheet = book.addWorksheet('Klik', { columns })
    await sheet.addRow({ store: 'A', photo: { picture: { path: picture }, link: 'https://cdn.example/1.png', text: 'Lihat foto' } })
    await book.close()

    assert.ok((await readEntry(path, 'xl/drawings/drawing1.xml')).includes('<a:hlinkClick r:id="rId2"/>'))
    assert.ok((await readEntry(path, 'xl/drawings/_rels/drawing1.xml.rels')).includes('TargetMode="External"'))
    assert.ok((await readEntry(path, 'xl/worksheets/sheet1.xml')).includes('HYPERLINK("https://cdn.example/1.png","Lihat foto")'))

    if (python === false) {
      const result = spawnSync('python3', ['-c', pythonCheck, path], { encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.trim(), 'ok')
    }
  })
})
