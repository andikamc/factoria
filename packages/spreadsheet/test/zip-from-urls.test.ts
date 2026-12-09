import assert from 'node:assert/strict'
import { access } from '@factoria-js/support/fs/promises'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { ZipArchive, zipEntryName, zipFromUrls } from '../src/index.ts'
import type { ZipFromUrlsProgress } from '../src/index.ts'
import { cleanup, tempFile } from './helpers.ts'

after(cleanup)

let server: Server
let base: string

before(async () => {
  server = createServer((request, response) => {
    if (request.url === '/ok/a.txt') return response.end('alpha')
    if (request.url === '/ok/b.txt') return response.end('bravo')
    if (request.url === '/big') {
      response.setHeader('content-length', String(100))
      return response.end(Buffer.alloc(100, 1))
    }
    if (request.url === '/flaky') {
      // Fails once with 503, then succeeds: one retry is enough.
      flakyHits += 1
      if (flakyHits === 1) {
        response.statusCode = 503
        return response.end()
      }
      return response.end('flaky')
    }
    response.statusCode = 404
    response.end('missing')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => new Promise<void>((resolve) => server.close(() => resolve())))

let flakyHits = 0

describe('zipEntryName', () => {
  it('joins parts with a slash and turns backslashes into slashes', () => {
    assert.equal(zipEntryName('Reports', 'Q1\\photos', 'a.jpg'), 'Reports/Q1/photos/a.jpg')
  })

  it('removes .. and empty segments and a leading slash', () => {
    assert.equal(zipEntryName('/../etc', '', '.', 'x.txt'), 'etc/x.txt')
  })

  it('removes control characters and characters Windows refuses', () => {
    assert.equal(zipEntryName('a<b>c:d"e|f?g*h\u0001.txt'), 'abcdefgh.txt')
  })

  it('caps each part at 120 characters', () => {
    assert.equal(zipEntryName('x'.repeat(200)).length, 120)
  })
})

describe('zipFromUrls', () => {
  it('writes every successful download, readable by ZipArchive', async () => {
    const path = tempFile('ok.zip')
    const result = await zipFromUrls(path, [
      { name: 'one/a.txt', url: `${base}/ok/a.txt` },
      { name: 'one/b.txt', url: `${base}/ok/b.txt` },
    ], { fetch: (url, init) => fetch(url, init) })
    assert.equal(result.written, 2)
    assert.deepEqual(result.failed, [])
    const archive = await ZipArchive.open(path)
    try {
      assert.equal(await archive.text('one/a.txt'), 'alpha')
      assert.equal(await archive.text('one/b.txt'), 'bravo')
    } finally {
      await archive.close()
    }
  })

  it('records a 404 and still writes a valid archive', async () => {
    const path = tempFile('missing.zip')
    const result = await zipFromUrls(path, [
      { name: 'ok.txt', url: `${base}/ok/a.txt` },
      { name: 'gone.txt', url: `${base}/nope` },
    ], { fetch: (url, init) => fetch(url, init) })
    assert.equal(result.written, 1)
    assert.deepEqual(result.failed, [{ name: 'gone.txt', url: `${base}/nope`, error: 'HTTP 404' }])
    const archive = await ZipArchive.open(path)
    try {
      assert.equal(archive.has('gone.txt'), false)
      assert.equal(await archive.text('ok.txt'), 'alpha')
    } finally {
      await archive.close()
    }
  })

  it('records an oversized file', async () => {
    const path = tempFile('big.zip')
    const result = await zipFromUrls(path, [{ name: 'big.bin', url: `${base}/big` }], { fetch: (url, init) => fetch(url, init), maxBytes: 10 })
    assert.equal(result.written, 0)
    assert.equal(result.failed.length, 1)
    assert.match(result.failed[0]!.error, /larger than 10 bytes/)
  })

  it('retries once on a 503 and then writes the file', async () => {
    flakyHits = 0
    const path = tempFile('flaky.zip')
    const result = await zipFromUrls(path, [{ name: 'flaky.txt', url: `${base}/flaky` }], { fetch: (url, init) => fetch(url, init) })
    assert.equal(result.written, 1)
    assert.deepEqual(result.failed, [])
  })

  it('refuses a non-web URL per entry', async () => {
    const path = tempFile('scheme.zip')
    const result = await zipFromUrls(path, [{ name: 'x.txt', url: 'file:///etc/passwd' }], { fetch: (url, init) => fetch(url, init) })
    assert.equal(result.written, 0)
    assert.equal(result.failed[0]!.error, 'Only http and https URLs can be downloaded.')
  })

  it('de-duplicates names before the extension', async () => {
    const path = tempFile('dupes.zip')
    const result = await zipFromUrls(path, [
      { name: 'photo.txt', url: `${base}/ok/a.txt` },
      { name: 'photo.txt', url: `${base}/ok/b.txt` },
    ], { fetch: (url, init) => fetch(url, init) })
    assert.equal(result.written, 2)
    const archive = await ZipArchive.open(path)
    try {
      assert.deepEqual(archive.entries.map((entry) => entry.name).toSorted(), ['photo (2).txt', 'photo.txt'])
    } finally {
      await archive.close()
    }
  })

  it('stores entries uncompressed when compress is false, and compresses by default', async () => {
    const storedPath = tempFile('stored.zip')
    await zipFromUrls(storedPath, [{ name: 'a.txt', url: `${base}/ok/a.txt` }], {
      fetch: (url, init) => fetch(url, init),
      compress: false,
    })
    const stored = await ZipArchive.open(storedPath)
    try {
      assert.equal(stored.entries[0]!.method, 0)
      assert.equal(await stored.text('a.txt'), 'alpha')
    } finally {
      await stored.close()
    }

    const deflatedPath = tempFile('deflated.zip')
    await zipFromUrls(deflatedPath, [{ name: 'a.txt', url: `${base}/ok/a.txt` }], {
      fetch: (url, init) => fetch(url, init),
    })
    const deflated = await ZipArchive.open(deflatedPath)
    try {
      assert.equal(deflated.entries[0]!.method, 8)
    } finally {
      await deflated.close()
    }
  })

  it('transforms downloaded bytes and records a failing transform per entry', async () => {
    const path = tempFile('transform.zip')
    const seen: string[] = []
    const result = await zipFromUrls(
      path,
      [
        { name: 'a.txt', url: `${base}/ok/a.txt` },
        { name: 'b.txt', url: `${base}/ok/b.txt` },
      ],
      {
        fetch: (url, init) => fetch(url, init),
        transform: async (bytes, entry, signal) => {
          seen.push(entry.name)
          assert.equal(signal.aborted, false)
          if (entry.name === 'b.txt') throw new Error('bad image')
          return Buffer.from(Buffer.from(bytes).toString('utf8').toUpperCase(), 'utf8')
        },
      },
    )
    assert.equal(result.written, 1)
    assert.deepEqual(result.failed, [{ name: 'b.txt', url: `${base}/ok/b.txt`, error: 'bad image' }])
    assert.deepEqual(seen.toSorted(), ['a.txt', 'b.txt'])
    const archive = await ZipArchive.open(path)
    try {
      assert.equal(await archive.text('a.txt'), 'ALPHA')
      assert.equal(archive.has('b.txt'), false)
    } finally {
      await archive.close()
    }
  })

  it('reports progress with done, failed and total', async () => {
    const path = tempFile('progress.zip')
    const events: ZipFromUrlsProgress[] = []
    const result = await zipFromUrls(
      path,
      [
        { name: 'a.txt', url: `${base}/ok/a.txt` },
        { name: 'missing.txt', url: `${base}/nope` },
        { name: 'b.txt', url: `${base}/ok/b.txt` },
      ],
      {
        fetch: (url, init) => fetch(url, init),
        concurrency: 1,
        onProgress: (progress) => {
          events.push(progress)
        },
      },
    )
    assert.equal(result.written, 2)
    assert.equal(result.failed.length, 1)
    assert.deepEqual(events, [
      { done: 1, failed: 0, total: 3 },
      { done: 2, failed: 1, total: 3 },
      { done: 3, failed: 1, total: 3 },
    ])
  })

  it('removes the partial ZIP file and rejects with FCT_E133 when aborted', async () => {
    const path = tempFile('aborted.zip')
    const controller = new AbortController()
    await assert.rejects(
      zipFromUrls(
        path,
        [
          { name: 'a.txt', url: `${base}/ok/a.txt` },
          { name: 'b.txt', url: `${base}/ok/b.txt` },
        ],
        {
          fetch: async (url, init) => {
            const response = await fetch(url, init)
            if (url.endsWith('/ok/b.txt')) controller.abort(new Error('stop'))
            return response
          },
          concurrency: 1,
          signal: controller.signal,
        },
      ),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E133',
    )
    await assert.rejects(access(path), { code: 'ENOENT' })
  })

  it('removes the partial ZIP file when the output fails', async () => {
    const missingDirPath = join(tempFile('missing-dir'), 'sub', 'out.zip')
    await assert.rejects(
      zipFromUrls(missingDirPath, [{ name: 'a.txt', url: `${base}/ok/a.txt` }], {
        fetch: (url, init) => fetch(url, init),
      }),
    )
    await assert.rejects(access(missingDirPath), { code: 'ENOENT' })

    const failingStream = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('disk full'))
      },
    })
    await assert.rejects(
      zipFromUrls(failingStream, [{ name: 'a.txt', url: `${base}/ok/a.txt` }], {
        fetch: (url, init) => fetch(url, init),
      }),
      /disk full/,
    )
  })
})
