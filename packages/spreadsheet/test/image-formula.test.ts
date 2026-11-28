import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { ZipArchive, createWorkbook } from '../src/index.ts'
import { imageFormula } from '../src/write/values.ts'
import { cleanup, tempFile } from './helpers.ts'

after(cleanup)

describe('imageFormula', () => {
  it('returns an _xlfn.IMAGE() formula for a URL', () => {
    assert.deepEqual(imageFormula('https://cdn.example/a.png'), { formula: '_xlfn.IMAGE("https://cdn.example/a.png")' })
  })

  it('adds alt text, with quotes doubled', () => {
    assert.equal(imageFormula('https://cdn.example/a.png', 'Toko "A"').formula, '_xlfn.IMAGE("https://cdn.example/a.png","Toko ""A""")')
  })

  it('accepts a URL of exactly 255 characters and refuses one of 256', () => {
    const base = 'https://cdn.example/'
    const url255 = base + 'a'.repeat(255 - base.length)
    assert.equal(url255.length, 255)
    assert.ok(imageFormula(url255).formula.startsWith('_xlfn.IMAGE("https://cdn.example/'))

    const url256 = url255 + 'a'
    assert.throws(
      () => imageFormula(url256),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E136' && error.meta.limit === 'imageUrl',
    )
  })

  it('writes the formula into a sheet, with no picture parts', async () => {
    const path = tempFile('image-formula.xlsx')
    const book = createWorkbook(path)
    const sheet = book.addWorksheet('Foto')
    await sheet.addRow(['A', imageFormula('https://cdn.example/a.png?x=1&y=2', 'foto')])
    const result = await book.close()

    const archive = await ZipArchive.open(path)
    try {
      const names = archive.entries.map((entry) => entry.name)
      assert.equal(names.some((name) => name.startsWith('xl/media/') || name.startsWith('xl/drawings/')), false)
      const sheetXml = await archive.text('xl/worksheets/sheet1.xml')
      assert.ok(sheetXml.includes('<f>_xlfn.IMAGE("https://cdn.example/a.png?x=1&amp;y=2","foto")</f>'))
    } finally {
      await archive.close()
    }
    assert.equal('pictures' in result, false)
  })
})
