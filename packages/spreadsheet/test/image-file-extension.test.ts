import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { imageExtensionFromUrl, imageFileExtension } from '../src/index.ts'

describe('imageFileExtension', () => {
  it('names each of the ten listed types from a URL path', () => {
    const cases: Array<[string, string]> = [
      ['jpg', 'jpg'],
      ['png', 'png'],
      ['gif', 'gif'],
      ['webp', 'webp'],
      ['bmp', 'bmp'],
      ['tiff', 'tiff'],
      ['svg', 'svg'],
      ['heic', 'heic'],
      ['heif', 'heif'],
      ['avif', 'avif'],
    ]
    for (const [extension, expected] of cases) {
      assert.equal(imageFileExtension(`https://cdn.example.com/photos/a.${extension}`), expected)
    }
  })

  it('is case-insensitive on the extension', () => {
    assert.equal(imageFileExtension('https://cdn.example.com/a.HEIC'), 'heic')
    assert.equal(imageFileExtension('https://cdn.example.com/a.Svg'), 'svg')
  })

  it('normalises jpeg to jpg and tif to tiff', () => {
    assert.equal(imageFileExtension('https://cdn.example.com/a.jpeg'), 'jpg')
    assert.equal(imageFileExtension('https://cdn.example.com/a.JPEG'), 'jpg')
    assert.equal(imageFileExtension('https://cdn.example.com/a.tif'), 'tiff')
    assert.equal(imageFileExtension('https://cdn.example.com/a.TIF'), 'tiff')
  })

  it('ignores the query string and fragment', () => {
    assert.equal(imageFileExtension('https://cdn.example.com/a.heif?w=200&ext=.png#top.gif'), 'heif')
    assert.equal(imageFileExtension('https://cdn.example.com/a.avif#frame.jpg'), 'avif')
    assert.equal(imageFileExtension('https://cdn.example.com/a?file=x.png'), undefined)
  })

  it('reads data URIs by subtype', () => {
    assert.equal(imageFileExtension('data:image/jpeg;base64,/9j/4AAQ'), 'jpg')
    assert.equal(imageFileExtension('data:image/JPG;base64,AAA='), 'jpg')
    assert.equal(imageFileExtension('data:image/svg+xml;utf8,<svg/>'), 'svg')
    assert.equal(imageFileExtension('data:image/tif;base64,AAA='), 'tiff')
    assert.equal(imageFileExtension('data:image/heic;base64,AAA='), 'heic')
    assert.equal(imageFileExtension('data:image/x-icon;base64,AAA='), undefined)
    assert.equal(imageFileExtension('data:text/plain,hello'), undefined)
  })

  it('returns undefined for a non-image extension, no extension, or empty input', () => {
    assert.equal(imageFileExtension('https://cdn.example.com/report.pdf'), undefined)
    assert.equal(imageFileExtension('https://cdn.example.com/photo'), undefined)
    assert.equal(imageFileExtension('   '), undefined)
  })

  it('reads a plain relative path', () => {
    assert.equal(imageFileExtension('photos/a.HEIC'), 'heic')
  })

  it('leaves imageExtensionFromUrl unchanged: it still rejects .heic', () => {
    assert.equal(imageExtensionFromUrl('https://cdn.example.com/a.heic'), undefined)
    assert.equal(imageExtensionFromUrl('photos/a.HEIC'), undefined)
  })
})
