import assert from 'node:assert/strict'
import { createWriteStream } from '@factoria-js/support/fs'
import { readdir, writeFile } from '@factoria-js/support/fs/promises'
import { dirname } from 'node:path'
import { after, describe, it } from 'node:test'
import { ZipArchive } from '../src/zip/reader.ts'
import { ZipWriter } from '../src/zip/writer.ts'
import { createPictureRegistry } from '../src/write/pictures.ts'
import type { PictureRegistry, WrittenPictures } from '../src/write/pictures.ts'
import type { PictureOptions, PictureValue } from '../src/write/picture-types.ts'
import { cleanup, gifHeader, jpegHeader, pngBytes, tempFile } from './helpers.ts'

after(cleanup)

const ONE_MIB = 1024 * 1024

/** A fresh, empty directory for the spool. */
const spoolDirectory = (): string => dirname(tempFile('spool'))

/** Writes `bytes` to a fresh temp file named `name` and returns its path. */
const fixture = async (name: string, bytes: Buffer): Promise<string> => {
  const path = tempFile(name)
  await writeFile(path, bytes)
  return path
}

/** Builds a zip with the pictures `fill` registers, disposes the registry, and returns the archive path and the write result. */
const build = async (
  options: PictureOptions,
  fill: (registry: PictureRegistry) => void | Promise<void>,
): Promise<{ path: string; written: WrittenPictures }> => {
  const path = tempFile('pictures.zip')
  const zip = new ZipWriter(createWriteStream(path))
  const registry = createPictureRegistry(options)
  await fill(registry)
  const written = await registry.write(zip, 6)
  await zip.close()
  await registry.dispose()
  return { path, written }
}

/** Reads the text of one entry of the archive at `path`. */
const readText = async (path: string, name: string): Promise<string> => {
  const archive = await ZipArchive.open(path)
  try {
    return await archive.text(name)
  } finally {
    await archive.close()
  }
}

/** The names of every entry of the archive at `path`. */
const entryNames = async (path: string): Promise<string[]> => {
  const archive = await ZipArchive.open(path)
  try {
    return archive.entries.map((entry) => entry.name)
  } finally {
    await archive.close()
  }
}

const mediaNames = (names: readonly string[]): string[] => names.filter((name) => name.startsWith('xl/media/'))

describe('picture registry', () => {
  it('places a PNG from a path with its drawing, relationships and media parts', async () => {
    const source = pngBytes(160, 120)
    const file = await fixture('real.png', source)
    let box: unknown
    const { path, written } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      box = registry.add(1, 4, 1, { picture: { path: file } })
    })

    assert.deepEqual(box, { width: 60, height: 60 })
    const archive = await ZipArchive.open(path)
    try {
      const names = archive.entries.map((entry) => entry.name)
      for (const name of ['xl/drawings/drawing1.xml', 'xl/drawings/_rels/drawing1.xml.rels', 'xl/worksheets/_rels/sheet1.xml.rels', 'xl/media/image1.png']) {
        assert.ok(names.includes(name), name)
      }
      const media = archive.entries.find((entry) => entry.name === 'xl/media/image1.png')
      assert.equal(media?.method, 0)
      assert.deepEqual(Buffer.from(await archive.bytes('xl/media/image1.png')), source)
    } finally {
      await archive.close()
    }

    const drawing = await readText(path, 'xl/drawings/drawing1.xml')
    assert.ok(drawing.includes('<xdr:col>1</xdr:col>'))
    assert.ok(drawing.includes('<xdr:row>4</xdr:row>'))
    assert.ok(drawing.includes('<xdr:ext cx="571500" cy="428625"/>'))
    assert.ok((await readText(path, 'xl/worksheets/_rels/sheet1.xml.rels')).includes('Target="../drawings/drawing1.xml"'))

    assert.deepEqual(written.drawings, [{ part: 1, drawing: 1 }])
    assert.deepEqual(written.extensions, ['png'])
    assert.deepEqual(written.result, { requested: 1, placed: 1, failed: 0, skipped: 0, distinct: 1, bytes: source.length })
    assert.equal(written.result.requested, written.result.placed + written.result.failed + written.result.skipped)
  })

  it('spools bytes sources to disk and removes the spool on dispose', async () => {
    const directory = spoolDirectory()
    const bytes = pngBytes(20, 20, 0x40)
    const { path, written } = await build({ spoolDir: directory, maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { bytes } })
    })

    assert.equal(written.result.placed, 1)
    assert.deepEqual(await entryNames(path).then(mediaNames), ['xl/media/image1.png'])
    assert.deepEqual(await readdir(directory), [])
  })

  it('places identical pictures once and shares one media part', async () => {
    const bytes = pngBytes(20, 20, 0x20)
    const fileB = await fixture('b.png', pngBytes(30, 30, 0x90))
    const { path, written } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { bytes } })
      registry.add(1, 1, 0, { picture: { bytes: Buffer.from(bytes) } })
      registry.add(1, 2, 0, { picture: { bytes } })
      registry.add(1, 3, 0, { picture: { path: fileB, key: 'k' } })
      registry.add(1, 4, 0, { picture: { path: fileB, key: 'k' } })
    })

    assert.deepEqual(written.result, { requested: 5, placed: 5, failed: 0, skipped: 0, distinct: 2, bytes: bytes.length + pngBytes(30, 30, 0x90).length })
    assert.equal(written.result.requested, written.result.placed + written.result.failed + written.result.skipped)
    assert.equal(mediaNames(await entryNames(path)).length, 2)
    const rels = await readText(path, 'xl/drawings/_rels/drawing1.xml.rels')
    assert.equal(rels.split('<Relationship ').length - 1, 2)
  })

  it('counts failed and skipped pictures without failing the write', async () => {
    const notPicture = await fixture('notes.pdf', Buffer.from('%PDF-1.7 not a picture at all'))
    const missing = tempFile('missing.png')
    const { path, written } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: Promise.reject(new Error('host down')) })
      registry.add(1, 1, 0, { picture: Promise.resolve(undefined) })
      registry.add(1, 2, 0, { picture: { path: notPicture } })
      registry.add(1, 3, 0, { picture: { path: missing } })
    })

    assert.deepEqual(written.result, { requested: 4, placed: 0, failed: 3, skipped: 1, distinct: 0, bytes: 0 })
    assert.equal(written.result.requested, written.result.placed + written.result.failed + written.result.skipped)
    const drawing = await readText(path, 'xl/drawings/drawing1.xml')
    assert.ok(!drawing.includes('<xdr:oneCellAnchor>'))
    assert.deepEqual(mediaNames(await entryNames(path)), [])
  })

  it('stops at maxCount and returns undefined for the cells that keep their link', async () => {
    const source = pngBytes(20, 20)
    const file = await fixture('same.png', source)
    const results: unknown[] = []
    const { written } = await build({ maxCount: 2, spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      for (let row = 0; row < 3; row++) results.push(registry.add(1, row, 0, { picture: { path: file } }))
    })

    assert.equal(results[2], undefined)
    assert.deepEqual(written.result, { requested: 3, placed: 2, failed: 0, skipped: 1, distinct: 1, bytes: source.length, stoppedBy: 'maxCount' })
    assert.equal(written.result.requested, written.result.placed + written.result.failed + written.result.skipped)
  })

  it('throws FCT_E136 with meta.limit on the first add past maxCount in error mode', async () => {
    const file = await fixture('error.png', pngBytes(20, 20))
    const registry = createPictureRegistry({ maxCount: 2, onLimit: 'error', spoolDir: spoolDirectory(), maxBytes: ONE_MIB })
    registry.add(1, 0, 0, { picture: { path: file } })
    registry.add(1, 1, 0, { picture: { path: file } })
    assert.throws(
      () => registry.add(1, 2, 0, { picture: { path: file } }),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'FCT_E136' && 'meta' in error && (error.meta as { limit?: unknown }).limit === 'maxCount',
    )
    await registry.dispose()
  })

  it('stops at maxBytes once the spooled bytes would exceed it', async () => {
    const a = pngBytes(20, 20, 0x10)
    const b = pngBytes(20, 20, 0xf0)
    const { written } = await build({ maxBytes: a.length + 10, spoolDir: spoolDirectory() }, (registry) => {
      registry.add(1, 0, 0, { picture: { bytes: a } })
      registry.add(1, 1, 0, { picture: { bytes: b } })
      // Let the first two sources settle before the third is added.
      return new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
        assert.equal(registry.add(1, 2, 0, { picture: { bytes: a } }), undefined)
      })
    })

    assert.deepEqual(written.result, { requested: 3, placed: 1, failed: 0, skipped: 2, distinct: 1, bytes: a.length, stoppedBy: 'maxBytes' })
    assert.equal(written.result.requested, written.result.placed + written.result.failed + written.result.skipped)
  })

  it('stops with spoolSpace when the disk has less free space than maxBytes, and writes no spool', async () => {
    const directory = spoolDirectory()
    const { written } = await build({ maxBytes: 2 ** 50, spoolDir: directory }, (registry) => {
      registry.add(1, 0, 0, { picture: { bytes: pngBytes(20, 20) } })
    })

    assert.equal(written.result.placed, 0)
    assert.equal(written.result.skipped, 1)
    assert.equal(written.result.stoppedBy, 'spoolSpace')
    assert.deepEqual(await readdir(directory), [])
  })

  it('writes one drawing per sheet part that shares a picture', async () => {
    const file = await fixture('shared.png', pngBytes(20, 20))
    const { path, written } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 1, 0, { picture: { path: file } })
      registry.add(3, 1, 0, { picture: { path: file } })
    })

    assert.deepEqual(written.drawings, [{ part: 1, drawing: 1 }, { part: 3, drawing: 2 }])
    assert.ok((await readText(path, 'xl/worksheets/_rels/sheet3.xml.rels')).includes('Target="../drawings/drawing2.xml"'))
    assert.equal(mediaNames(await entryNames(path)).length, 1)
  })

  it('rejects a box that cannot fit a row, or has no size, with FCT_E136', () => {
    const registry = createPictureRegistry({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB })
    const tall: PictureValue = { picture: undefined, box: { width: 60, height: 600 } }
    const empty: PictureValue = { picture: undefined, box: { width: 0, height: 10 } }
    for (const value of [tall, empty]) {
      assert.throws(
        () => registry.add(1, 1, 0, value),
        (error: unknown) => error instanceof Error && 'code' in error && error.code === 'FCT_E136',
      )
    }
  })

  it('cancels with FCT_E133 when the signal aborts while sources are pending', async () => {
    const directory = spoolDirectory()
    const controller = new AbortController()
    const registry = createPictureRegistry({ spoolDir: directory, maxBytes: ONE_MIB }, controller.signal)
    const path = tempFile('cancel.zip')
    const zip = new ZipWriter(createWriteStream(path))
    registry.add(1, 0, 0, { picture: new Promise(() => {}) })
    registry.add(1, 1, 0, { picture: { bytes: pngBytes(20, 20) } })

    const writing = registry.write(zip, 6)
    controller.abort()
    await assert.rejects(writing, (error: unknown) => error instanceof Error && 'code' in error && error.code === 'FCT_E133')
    await registry.dispose()
    assert.deepEqual(await readdir(directory), [])
    zip.abort()
  })

  it('escapes the alternative text of a picture', async () => {
    const file = await fixture('alt.png', pngBytes(20, 20))
    const { path } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: file }, alt: 'a "b" <c>' })
    })

    assert.ok((await readText(path, 'xl/drawings/drawing1.xml')).includes('descr="a &quot;b&quot; &lt;c&gt;"'))
  })

  it('names JPEG and GIF media parts by their format', async () => {
    const jpeg = await fixture('photo.jpg', jpegHeader(640, 480))
    const gif = await fixture('anim.gif', gifHeader(30, 20))
    const { path, written } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: jpeg } })
      registry.add(1, 1, 0, { picture: { path: gif } })
    })

    const names = await entryNames(path)
    assert.ok(names.includes('xl/media/image1.jpeg'))
    assert.ok(names.includes('xl/media/image2.gif'))
    assert.deepEqual(written.extensions, ['jpeg', 'gif'])
    assert.equal(written.result.requested, written.result.placed + written.result.failed + written.result.skipped)
  })
})

describe('picture links (SPR-P09)', () => {
  it('makes a linked picture clickable through a hyperlink relationship', async () => {
    const file = await fixture('clickable.png', pngBytes(20, 20))
    const { path } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: file }, link: 'https://cdn.example/1.png' })
    })

    const drawing = await readText(path, 'xl/drawings/drawing1.xml')
    assert.ok(drawing.includes('<a:blip r:embed="rId1"/>'))
    assert.ok(drawing.includes('<xdr:cNvPr id="2" name="Picture 1"><a:hlinkClick r:id="rId2"/></xdr:cNvPr>'))
    assert.ok(
      (await readText(path, 'xl/drawings/_rels/drawing1.xml.rels')).includes(
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://cdn.example/1.png" TargetMode="External"/>',
      ),
    )
  })

  it('leaves an unlinked picture with a self-closing cNvPr and no hyperlink', async () => {
    const file = await fixture('plain.png', pngBytes(20, 20))
    const { path } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: file } })
    })

    const drawing = await readText(path, 'xl/drawings/drawing1.xml')
    assert.ok(drawing.includes('name="Picture 1"/>'))
    assert.equal(drawing.includes('hlinkClick'), false)
    assert.equal((await readText(path, 'xl/drawings/_rels/drawing1.xml.rels')).includes('/hyperlink"'), false)
  })

  it('writes alt text and the link together on one cNvPr', async () => {
    const file = await fixture('alt-link.png', pngBytes(20, 20))
    const { path } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: file }, alt: 'foto toko', link: 'https://cdn.example/1.png' })
    })

    assert.ok((await readText(path, 'xl/drawings/drawing1.xml')).includes('<xdr:cNvPr id="2" name="Picture 1" descr="foto toko"><a:hlinkClick r:id="rId2"/></xdr:cNvPr>'))
  })

  it('shares one hyperlink relationship for the same link and adds one for a different link', async () => {
    const file = await fixture('shared-link.png', pngBytes(20, 20))
    const { path } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: file }, link: 'https://cdn.example/a.png' })
      registry.add(1, 1, 0, { picture: { path: file }, link: 'https://cdn.example/a.png' })
      registry.add(1, 2, 0, { picture: { path: file }, link: 'https://cdn.example/b.png' })
    })

    const rels = await readText(path, 'xl/drawings/_rels/drawing1.xml.rels')
    assert.equal(rels.split('/hyperlink"').length - 1, 2)
    assert.equal(rels.split('/image"').length - 1, 1)
  })

  it('encodes and escapes a link with a space, an ampersand and quotes', async () => {
    const link = 'https://cdn.example/a b.png?x=1&y="2"'
    const href = new URL(link).href
    const file = await fixture('encoded-link.png', pngBytes(20, 20))
    const { path } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: file }, link })
    })

    assert.equal(href.includes('"'), false)
    assert.equal(href.includes(' '), false)
    assert.ok((await readText(path, 'xl/drawings/_rels/drawing1.xml.rels')).includes(`Target="${href.replaceAll('&', '&amp;')}"`))
  })

  it('places a picture whose link Excel cannot take, without a hyperlink', async () => {
    const file = await fixture('bad-link.png', pngBytes(20, 20))
    const { path, written } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB }, (registry) => {
      registry.add(1, 0, 0, { picture: { path: file }, link: 'not a url' })
      registry.add(1, 1, 0, { picture: { path: file }, link: `https://cdn.example/${'a'.repeat(2100)}` })
    })

    assert.equal(written.result.placed, 2)
    const drawing = await readText(path, 'xl/drawings/drawing1.xml')
    assert.equal(drawing.split('<xdr:oneCellAnchor>').length - 1, 2)
    assert.equal(drawing.includes('hlinkClick'), false)
    assert.equal((await readText(path, 'xl/drawings/_rels/drawing1.xml.rels')).includes('/hyperlink"'), false)
  })

  it('places a picture without a link past 65 530 distinct links', async () => {
    const file = await fixture('many-links.png', pngBytes(20, 20))
    const { path, written } = await build({ spoolDir: spoolDirectory(), maxBytes: ONE_MIB, maxCount: 70_000 }, (registry) => {
      for (let i = 0; i < 65_531; i++) registry.add(1, i, 0, { picture: { path: file, key: 'same' }, link: `https://cdn.example/${i}.png` })
    })

    assert.equal(written.result.placed, 65_531)
    assert.equal(written.result.distinct, 1)
    const archive = await ZipArchive.open(path, { maxRatio: 100_000 })
    try {
      const rels = await archive.text('xl/drawings/_rels/drawing1.xml.rels')
      const drawing = await archive.text('xl/drawings/drawing1.xml')
      assert.equal(rels.split('/hyperlink"').length - 1, 65_530)
      assert.equal(drawing.split('<xdr:oneCellAnchor>').length - 1, 65_531)
      assert.equal(drawing.split('<a:hlinkClick ').length - 1, 65_530)
    } finally {
      await archive.close()
    }
  })
})
