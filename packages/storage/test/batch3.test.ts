import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { checksumFile, filesystem, local, slugFilename, spoolUploads } from '../src/index.ts'
import type { SpooledUploads, SpoolUploadOptions } from '../src/index.ts'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
const PDF = new TextEncoder().encode('%PDF-1.7\nhello')
const BOUNDARY = '----factoria-batch3'

function multipartBody(parts: Array<{ name: string; filename?: string; bytes: Uint8Array | string; type?: string }>): Uint8Array {
  const pieces: Uint8Array[] = []
  const text = (value: string): void => void pieces.push(new TextEncoder().encode(value))
  for (const part of parts) {
    text(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"${part.filename === undefined ? '' : `; filename="${part.filename}"`}\r\n`)
    if (part.type !== undefined) text(`Content-Type: ${part.type}\r\n`)
    text('\r\n')
    if (typeof part.bytes === 'string') text(part.bytes)
    else pieces.push(part.bytes)
    text('\r\n')
  }
  text(`--${BOUNDARY}--\r\n`)
  return Buffer.concat(pieces)
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-batch3-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('slugFilename', () => {
  it('produces an ASCII-safe segment, strips diacritics, collapses runs and trims dots/dashes', () => {
    assert.equal(slugFilename('Café Résumé (2026)!.pdf'), 'Cafe-Resume-2026.pdf')
    assert.equal(slugFilename('../../My   Holiday---Photo..png'), 'My-Holiday-Photo.png')
    assert.equal(slugFilename('...leading-and-trailing---.txt'), 'leading-and-trailing.txt')
    assert.equal(slugFilename('my__file__name.tar.gz'), 'my_file_name.tar.gz')
    assert.equal(slugFilename('.htaccess'), 'htaccess')
  })

  it('never returns empty, . or .. and uses fallback when stem vanishes', () => {
    assert.equal(slugFilename(''), 'file')
    assert.equal(slugFilename('.'), 'file')
    assert.equal(slugFilename('..'), 'file')
    assert.equal(slugFilename('...---...'), 'file')
    assert.equal(slugFilename('文件.pdf'), 'file.pdf')
    assert.equal(slugFilename('🎉🎉', 'upload'), 'upload')
    assert.equal(slugFilename('???', '..'), 'file')
  })

  it('caps length at 120 characters while preserving the extension', () => {
    const long = `${'a'.repeat(150)}.pdf`
    const slugged = slugFilename(long)
    assert.equal(slugged.length, 120)
    assert.ok(slugged.endsWith('.pdf'))
    assert.equal(slugged, `${'a'.repeat(116)}.pdf`)
  })
})

describe('ResponseOptions.sandbox', () => {
  it('adds strict content-security-policy and x-content-type-options when sandbox is true, and omits CSP by default', async () => {
    await withDir(async (dir) => {
      const fs = filesystem(local({ root: join(dir, 'root') }))
      await fs.put('preview.html', '<h1>Hi</h1>')

      const plain = await fs.response('preview.html')
      assert.equal(plain.headers.get('content-security-policy'), null)
      assert.equal(plain.headers.get('x-content-type-options'), 'nosniff')
      await plain.body?.cancel()

      const sandboxed = await fs.response('preview.html', undefined, {
        sandbox: true,
        headers: { 'content-security-policy': "default-src *" },
      })
      assert.equal(sandboxed.headers.get('content-security-policy'), "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
      assert.equal(sandboxed.headers.get('x-content-type-options'), 'nosniff')
      await sandboxed.body?.cancel()

      const downloaded = await fs.download('preview.html', 'safe.html', { sandbox: true })
      assert.equal(downloaded.headers.get('content-security-policy'), "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
      assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff')
      await downloaded.body?.cancel()
    })
  })
})

describe('checksumFile', () => {
  it('streams a local file and computes sha256 by default or a requested algorithm', async () => {
    await withDir(async (dir) => {
      const file = join(dir, 'data.bin')
      const content = Buffer.alloc(256 * 1024 + 17, 0xab)
      await writeFile(file, content)
      assert.equal(await checksumFile(file), createHash('sha256').update(content).digest('hex'))
      assert.equal(await checksumFile(file, 'md5'), createHash('md5').update(content).digest('hex'))
      assert.equal(await checksumFile(file, 'sha512'), createHash('sha512').update(content).digest('hex'))

      await assert.rejects(checksumFile(join(dir, 'missing.bin')), { code: 'ENOENT' })
      await assert.rejects(checksumFile(dir), (err: unknown) => isFactoriaError(err) && err.code === 'FCT_E105')
    })
  })
})

describe('spoolUploads', () => {
  it('writes validated files to mode 0o600 temp files with checksums and cleans up on asyncDispose', async () => {
    await withDir(async (dir) => {
      const spoolRoot = join(dir, 'spool')
      let captured: SpooledUploads | undefined
      await using app = await createTestApp({
        plugins: [http()],
        routes: (router) => {
          router.post('/spool', { bodyLimit: 1024 * 1024 }, async (ctx) => {
            await using spooled = await spoolUploads(ctx, {
              maxBytes: 100_000,
              allowedTypes: ['image/png', 'application/pdf'],
              maxFiles: 3,
              tempDir: dir,
            })
            captured = spooled
            assert.equal(Object.getPrototypeOf(spooled.fields), null)
            assert.deepEqual({ ...spooled.fields }, { note: 'hello', tag: ['a', 'b'] })
            assert.equal(spooled.files.length, 2)
            for (const file of spooled.files) {
              const info = await stat(file.path)
              assert.equal(info.mode & 0o777, 0o600)
              const bytes = await readFile(file.path)
              assert.equal(file.size, bytes.byteLength)
              assert.equal(file.checksum, createHash('sha256').update(bytes).digest('hex'))
            }
            return {
              files: spooled.files.map((f) => ({ field: f.field, name: f.name, type: f.type, size: f.size, checksum: f.checksum, path: f.path })),
              fields: spooled.fields,
            }
          })
        },
      })
      void spoolRoot
      const body = multipartBody([
        { name: 'note', bytes: 'hello' },
        { name: 'tag', bytes: 'a' },
        { name: 'tag', bytes: 'b' },
        { name: 'avatar', filename: '../../me.png', bytes: PNG },
        { name: 'doc', filename: 'report.pdf', bytes: PDF },
      ])
      const res = await app.http.post('/spool', {
        headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
        body: body as Uint8Array<ArrayBuffer>,
      })
      res.assertStatus(200)
      assert.ok(captured !== undefined)
      const [first, second] = captured.files
      assert.equal(first?.field, 'avatar')
      assert.equal(first?.name, 'me.png')
      assert.equal(first?.type, 'image/png')
      assert.equal(second?.field, 'doc')
      assert.equal(second?.type, 'application/pdf')
      // After await using scope exits, temp files and spool directory are gone
      await assert.rejects(stat(first!.path), { code: 'ENOENT' })
      await assert.rejects(stat(dirname(first!.path)), { code: 'ENOENT' })
    })
  })

  it('cleans up already-spooled temp files when a later file is refused or signal aborts', async () => {
    await withDir(async (dir) => {
      const spoolParent = join(dir, 'spools')
      await import('@factoria-js/support/fs/promises').then((fs) => fs.mkdir(spoolParent, { recursive: true }))

      const runSpool = async (body: Uint8Array, extra: Partial<SpoolUploadOptions> = {}) => {
        await using app = await createTestApp({
          plugins: [http()],
          routes: (router) => {
            router.post('/spool', { bodyLimit: 1024 * 1024 }, async (ctx) => {
              await using spooled = await spoolUploads(ctx, {
                maxBytes: 1024,
                allowedTypes: ['image/png'],
                maxFiles: 3,
                tempDir: spoolParent,
                ...extra,
              })
              return { count: spooled.files.length }
            })
          },
        })
        return app.http.post('/spool', {
          headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
          body: body as Uint8Array<ArrayBuffer>,
        })
      }

      const php = new TextEncoder().encode('<?php echo 1; ?>')
      const bad = await runSpool(
        multipartBody([
          { name: 'ok', filename: 'ok.png', bytes: PNG },
          { name: 'bad', filename: 'evil.png', bytes: php },
        ]),
      )
      bad.assertProblem(422, 'FCT_E104')
      assert.deepEqual(await readdir(spoolParent), [], 'no temp dirs left after refusal')

      const oversized = await runSpool(
        multipartBody([
          { name: 'ok', filename: 'ok.png', bytes: PNG },
          { name: 'big', filename: 'big.png', bytes: new Uint8Array([...PNG, ...new Uint8Array(2048)]) },
        ]),
      )
      oversized.assertProblem(413, 'FCT_E043')
      assert.deepEqual(await readdir(spoolParent), [], 'no temp dirs left after size limit')

      const controller = new AbortController()
      controller.abort()
      const aborted = await runSpool(
        multipartBody([{ name: 'ok', filename: 'ok.png', bytes: PNG }]),
        { signal: controller.signal },
      )
      assert.notEqual(aborted.status, 200)
      assert.deepEqual(await readdir(spoolParent), [], 'no temp dirs left after abort')
    })
  })
})
