import assert from 'node:assert/strict'
import { writeFile } from '@factoria-js/support/fs/promises'
import { after, describe, it } from 'node:test'
import { fitPicture, pictureRowHeight, readPictureInfo } from '../src/write/picture-info.ts'
import { cleanup, gifHeader, jpegHeader, pngBytes, pngHeader, tempFile } from './helpers.ts'

after(cleanup)

/** Writes `bytes` to a fresh temp file named `name` and returns its path. */
const fixture = async (name: string, bytes: Buffer): Promise<string> => {
  const path = tempFile(name)
  await writeFile(path, bytes)
  return path
}

describe('readPictureInfo', () => {
  it('reads the size of a real PNG', async () => {
    assert.deepEqual(await readPictureInfo(await fixture('real.png', pngBytes(160, 120))), { format: 'png', width: 160, height: 120 })
  })

  it('reads the size of a GIF header', async () => {
    assert.deepEqual(await readPictureInfo(await fixture('a.gif', gifHeader(30, 20))), { format: 'gif', width: 30, height: 20 })
  })

  it('reads the size of a JPEG frame', async () => {
    assert.deepEqual(await readPictureInfo(await fixture('a.jpg', jpegHeader(640, 480))), { format: 'jpeg', width: 640, height: 480 })
  })

  it('skips large APP1 segments before the JPEG frame', async () => {
    assert.deepEqual(await readPictureInfo(await fixture('big.jpg', jpegHeader(640, 480, [60000, 60000, 60000]))), { format: 'jpeg', width: 640, height: 480 })
  })

  it('reads a large PNG size without decoding pixels', async () => {
    assert.deepEqual(await readPictureInfo(await fixture('huge.png', pngHeader(20000, 20000))), { format: 'png', width: 20000, height: 20000 })
  })

  it('returns undefined for bytes that are not a well-formed picture', async () => {
    const cases: Array<[string, Buffer]> = [
      ['fake.jpg', Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj\n')],
      ['empty.bin', Buffer.alloc(0)],
      ['signature-only.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      ['zero.png', pngHeader(0, 10)],
      // Long enough to pass the 10-byte floor, so the segment walk itself meets start-of-scan before any frame.
      ['scan-first.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])],
      ['frame-cut-short.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x00])],
      ['note.txt', Buffer.from('hello world, plain text')],
    ]
    for (const [name, bytes] of cases) {
      assert.equal(await readPictureInfo(await fixture(name, bytes)), undefined, name)
    }
  })
})

describe('fitPicture', () => {
  it('scales a tall-and-wide picture down to fit the box and never enlarges', () => {
    assert.deepEqual(fitPicture({ width: 160, height: 120 }, { width: 60, height: 60 }), { width: 60, height: 45 })
    assert.deepEqual(fitPicture({ width: 30, height: 20 }, { width: 60, height: 60 }), { width: 30, height: 20 })
    assert.deepEqual(fitPicture({ width: 1000, height: 1 }, { width: 60, height: 60 }), { width: 60, height: 1 })
    assert.deepEqual(fitPicture({ width: 120, height: 160 }, { width: 60, height: 60 }), { width: 45, height: 60 })
  })
})

describe('pictureRowHeight', () => {
  it('adds padding above and below the box, in points', () => {
    assert.equal(pictureRowHeight({ width: 60, height: 60 }), 51)
  })
})
