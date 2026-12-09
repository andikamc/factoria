import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createStorageManager, filesystem, local, normalizePath, readOnly, scoped } from '../src/index.ts'
import type { Disk, FileContents, Filesystem } from '../src/index.ts'

async function withDisk(run: (disk: Filesystem, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-fs-'))
  try {
    await run(filesystem(local({ root: join(dir, 'root') })), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(isFactoriaError(caught) && caught.code === code, `expected ${code}, got ${String(caught)}`)
}

/** A disk with only the required Disk members: no copy, move, stat, list or directory operations. */
function minimalDisk(): Disk & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>()
  const disk: Disk & { files: Map<string, Uint8Array> } = {
    files,
    visibility: 'private',
    async put(path: string, contents: FileContents) {
      if (contents instanceof ReadableStream) {
        const chunks: Uint8Array[] = []
        for await (const chunk of contents as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk)
        files.set(normalizePath(path), Buffer.concat(chunks))
        return
      }
      files.set(normalizePath(path), typeof contents === 'string' ? new TextEncoder().encode(contents) : (contents as Uint8Array))
    },
    async get(path: string) {
      const bytes = files.get(normalizePath(path))
      if (bytes === undefined) throw new Error('missing')
      return bytes
    },
    async stream(path: string) {
      const bytes = files.get(normalizePath(path))
      if (bytes === undefined) throw new Error('missing')
      return new Response(bytes).body as ReadableStream<Uint8Array>
    },
    async exists(path: string) {
      return files.has(normalizePath(path))
    },
    async delete(path: string) {
      files.delete(normalizePath(path))
    },
    url: (path: string) => path,
    async temporaryUrl(path: string) {
      return path
    },
  }
  return disk
}

test('filesystem: reads, writes, text, json, missing and delete on a local disk', () =>
  withDisk(async (fs) => {
    await fs.put('a/data.json', '{"x":1}')
    assert.deepEqual(await fs.json<{ x: number }>('a/data.json'), { x: 1 })
    await fs.put('a/note.txt', 'héllo')
    assert.equal(await fs.text('a/note.txt'), 'héllo')
    await fs.put('a/bad.json', '{nope')
    await assert.rejects(fs.json('a/bad.json'), (error: Error) => error.message.includes('a/bad.json') && error.cause instanceof SyntaxError)
    assert.equal(await fs.missing('a/note.txt'), false)
    assert.equal(await fs.missing('a/none.txt'), true)
    await fs.delete(['a/note.txt', 'a/data.json'])
    await fs.delete('a/bad.json')
    assert.equal(await fs.missing('a/note.txt'), true)
    await fs.delete('a/bad.json')
    await rejectsWith(fs.text('a/none.txt'), 'FCT_E105')
  }))

test('filesystem: copy, move, size and lastModified use the local disk natively', () =>
  withDisk(async (fs) => {
    await fs.put('src.txt', 'twelve bytes')
    await fs.copy('src.txt', 'copy/c.txt')
    await fs.move('src.txt', 'moved/m.txt')
    assert.equal(await fs.missing('src.txt'), true)
    assert.equal(await fs.text('copy/c.txt'), 'twelve bytes')
    assert.equal(await fs.size('moved/m.txt'), 12)
    assert.ok((await fs.lastModified('moved/m.txt')) instanceof Date)
  }))

test('filesystem: mimeType prefers the stored type, then sniffs, then the extension', () =>
  withDisk(async (fs) => {
    const zip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    await fs.put('report.xlsx', zip)
    assert.equal(await fs.mimeType('report.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    await fs.put('archive.zip', zip)
    assert.equal(await fs.mimeType('archive.zip'), 'application/zip')
    await fs.put('image.bin', Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))
    assert.equal(await fs.mimeType('image.bin'), 'image/png')
    await fs.put('table.csv', 'a,b\n1,2\n')
    assert.equal(await fs.mimeType('table.csv'), 'text/csv; charset=utf-8')
    await fs.put('blob.unknown', 'opaque bytes')
    assert.equal(await fs.mimeType('blob.unknown'), 'application/octet-stream')
  }))

test('filesystem: checksum hashes while streaming, sha256 by default and md5 on request', () =>
  withDisk(async (fs) => {
    await fs.put('h.txt', 'abc')
    assert.equal(await fs.checksum('h.txt'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    assert.equal(await fs.checksum('h.txt', 'md5'), '900150983cd24fb0d6963f7d28e17f72')
  }))

test('filesystem: prepend and append treat a missing file as empty', () =>
  withDisk(async (fs) => {
    await fs.append('log.txt', 'second\n')
    await fs.prepend('log.txt', 'first\n')
    await fs.append('log.txt', new TextEncoder().encode('third\n'))
    assert.equal(await fs.text('log.txt'), 'first\nsecond\nthird\n')
  }))

test('filesystem: files, allFiles, directories, allDirectories and directoryExists', () =>
  withDisk(async (fs) => {
    await fs.put('top.txt', '1')
    await fs.put('d/one.txt', '2')
    await fs.put('d/e/two.txt', '3')
    await fs.makeDirectory('empty')
    assert.deepEqual(await fs.files(), ['top.txt'])
    assert.deepEqual(await fs.allFiles(), ['d/e/two.txt', 'd/one.txt', 'top.txt'])
    assert.deepEqual(await fs.directories(), ['d', 'empty'])
    assert.deepEqual(await fs.allDirectories(), ['d', 'd/e', 'empty'])
    assert.deepEqual(await fs.files('d'), ['d/one.txt'])
    assert.equal(await fs.directoryExists('empty'), true)
    assert.equal(await fs.directoryExists('nope'), false)
    await fs.deleteDirectory('d')
    assert.equal(await fs.directoryExists('d'), false)
  }))

test('filesystem: visibility, directories and the root are delegated', () =>
  withDisk(async (fs) => {
    await fs.put('v.txt', 'x')
    await fs.setVisibility('v.txt', 'public')
    assert.equal(await fs.getVisibility('v.txt'), 'public')
    await fs.makeDirectory('made/deep')
    assert.equal(await fs.directoryExists('made/deep'), true)
    await rejectsWith(fs.temporaryUploadUrl('v.txt', 60), 'FCT_E140')
  }))

test('filesystem: the fallbacks use only the required members and report FCT_E140 for the rest', async () => {
  const fs = filesystem(minimalDisk())
  await fs.put('src/a.txt', 'hello')
  await fs.copy('src/a.txt', 'dst/b.txt')
  assert.equal(await fs.text('dst/b.txt'), 'hello')
  await fs.move('dst/b.txt', 'dst/c.txt')
  assert.equal(await fs.missing('dst/b.txt'), true)
  assert.equal(await fs.text('dst/c.txt'), 'hello')
  await rejectsWith(fs.size('src/a.txt'), 'FCT_E140')
  await rejectsWith(fs.lastModified('src/a.txt'), 'FCT_E140')
  await rejectsWith(fs.files(), 'FCT_E140')
  await rejectsWith(fs.allDirectories(), 'FCT_E140')
  await rejectsWith(fs.makeDirectory('x'), 'FCT_E140')
  await rejectsWith(fs.deleteDirectory('x'), 'FCT_E140')
  await rejectsWith(fs.getVisibility('src/a.txt'), 'FCT_E140')
  await rejectsWith(fs.setVisibility('src/a.txt', 'public'), 'FCT_E140')
  await rejectsWith(fs.temporaryUploadUrl('src/a.txt', 60), 'FCT_E140')
  assert.equal(await fs.mimeType('src/a.txt'), 'text/plain; charset=utf-8')
  const response = await fs.download('src/a.txt')
  assert.equal(response.headers.get('content-length'), null, 'no stat, so no content-length')
  assert.equal(await response.text(), 'hello')
})

test('filesystem: scoped paths stay under the prefix, list strips it and root prefix is refused', async () => {
  await withDisk(async (fs, dir) => {
    const reports = fs.scoped('tenants/acme')
    await reports.put('2026/q1.txt', 'q1')
    assert.equal(await readFile(join(dir, 'root', 'tenants', 'acme', '2026', 'q1.txt'), 'utf8'), 'q1')
    assert.equal(await reports.text('2026/q1.txt'), 'q1')
    assert.deepEqual(await reports.files('2026'), ['2026/q1.txt'])
    assert.deepEqual(await reports.allFiles(), ['2026/q1.txt'])
    assert.deepEqual(await reports.allDirectories(), ['2026'])
    assert.deepEqual(await reports.allFiles(''), ['2026/q1.txt'])
    assert.equal(reports.url('2026/q1.txt'), 'tenants/acme/2026/q1.txt')
    assert.equal(reports.path('x.txt'), join(dir, 'root', 'tenants', 'acme', 'x.txt'))
    await rejectsWith((async () => reports.get('../../secret.txt'))(), 'FCT_E104')
    await rejectsWith((async () => reports.put('../x.txt', 'x'))(), 'FCT_E104')
    await rejectsWith((async () => reports.delete('/abs.txt'))(), 'FCT_E104')
    assert.throws(() => scoped(local({ root: join(dir, 'r2') }), ''), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    assert.throws(() => scoped(local({ root: join(dir, 'r3') }), '/'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    await stat(join(dir, 'root', 'tenants', 'acme'))
  })
})

test('readOnly: every write is refused with FCT_E139 and meta.operation, reads work', async () => {
  await withDisk(async (fs) => {
    await fs.put('a.txt', 'keep')
    const ro = fs.readOnly()
    assert.equal(await ro.text('a.txt'), 'keep')
    assert.equal(await ro.exists('a.txt'), true)
    const operations: Array<[string, () => Promise<unknown>]> = [
      ['put', () => ro.put('b.txt', 'x')],
      ['delete', () => ro.delete('a.txt')],
      ['copy', () => ro.copy('a.txt', 'c.txt')],
      ['move', () => ro.move('a.txt', 'd.txt')],
      ['makeDirectory', () => ro.makeDirectory('dir')],
      ['deleteDirectory', () => ro.deleteDirectory('dir')],
      ['setVisibility', () => ro.setVisibility('a.txt', 'public')],
    ]
    for (const [operation, attempt] of operations) {
      let caught: unknown
      try {
        await attempt()
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught) && caught.code === 'FCT_E139', operation)
      assert.equal(caught.meta.operation, operation)
    }
    assert.equal(await fs.text('a.txt'), 'keep')
    assert.equal(await fs.missing('b.txt'), true)
  })
})

test('the standalone readOnly and scoped wrappers can be used in a config', async () => {
  await withDisk(async (fs, dir) => {
    const base = local({ root: join(dir, 'cfg') })
    const manager = createStorageManager({ default: 'ro', disks: { ro: readOnly(base), tenant: scoped(base, 'acme') } })
    await base.put('seed.txt', 'seed')
    await rejectsWith(manager.disk('ro').put('x.txt', 'x'), 'FCT_E139')
    assert.equal(await manager.disk('ro').text('seed.txt'), 'seed')
    await manager.disk('tenant').put('t.txt', 't')
    assert.equal(await base.exists('acme/t.txt'), true)
    assert.ok(fs)
  })
})

test('download and response set the headers, a non-ASCII name, and refuse CR, LF and NUL', async () => {
  await withDisk(async (fs) => {
    await fs.put('exports/2026.xlsx', Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))
    const download = await fs.download('exports/2026.xlsx', 'Laporan Ñ.xlsx')
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    assert.equal(download.headers.get('content-length'), '8')
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(download.headers.get('content-disposition'), `attachment; filename="Laporan _.xlsx"; filename*=UTF-8''${encodeURIComponent('Laporan Ñ.xlsx')}`)

    const inline = await fs.response('exports/2026.xlsx')
    assert.equal(inline.headers.get('content-disposition'), `inline; filename="2026.xlsx"; filename*=UTF-8''2026.xlsx`)

    const quoted = await fs.download('exports/2026.xlsx', 'a"b\\c.xlsx')
    assert.equal(quoted.headers.get('content-disposition'), `attachment; filename="a_b_c.xlsx"; filename*=UTF-8''a%22b%5Cc.xlsx`)

    for (const name of ['bad\r\nSet-Cookie: x=1', 'bad\nname', 'bad\0name']) {
      await rejectsWith(fs.download('exports/2026.xlsx', name), 'FCT_E104')
    }
    await download.body?.cancel()
  })
})

test('scoped: deleting the prefix root is refused with FCT_E104 and nothing is removed', async () => {
  await withDisk(async (fs) => {
    const tenant = fs.scoped('tenants/acme')
    await tenant.put('keep.txt', 'stay')
    await tenant.put('sub/inner.txt', 'inner')
    for (const root of ['', '.', './']) {
      await rejectsWith((async () => tenant.deleteDirectory(root))(), 'FCT_E104')
    }
    assert.equal(await tenant.text('keep.txt'), 'stay')
    await tenant.deleteDirectory('sub')
    assert.equal(await tenant.missing('sub/inner.txt'), true)
    assert.equal(await tenant.text('keep.txt'), 'stay')
  })
})

test('download: filename* percent-encodes the RFC 5987 excluded characters ( ) \' *', async () => {
  await withDisk(async (fs) => {
    await fs.put('exports/x.xlsx', 'data')
    const response = await fs.download('exports/x.xlsx', "Laporan (1)'s*.xlsx")
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="Laporan (1)'s*.xlsx"; filename*=UTF-8''Laporan%20%281%29%27s%2A.xlsx`)
    await response.body?.cancel()
  })
})

test('fake(): assertions pass and fail on the temporary disk, and cleanup restores the original', async () => {
  await withDisk(async (_fs, dir) => {
    const original = local({ root: join(dir, 'original') })
    const manager = createStorageManager({ default: 'main', disks: { main: original } })
    await original.put('real.txt', 'real')
    const before = manager.disk()
    const fake = await manager.fake()
    const fakeRoot = fake.path('x').replace(/\/x$/, '')
    assert.equal(await manager.disk().exists('real.txt'), false, 'the fake disk starts empty')
    await manager.disk().put('made.txt', 'made')
    await fake.assertExists('made.txt')
    await fake.assertMissing(['real.txt', 'nope.txt'])
    await assert.rejects(fake.assertExists(['made.txt', 'absent.txt']), (error: Error) => error.name === 'AssertionError' && error.message.includes('absent.txt') && error.message.includes('main'))
    await assert.rejects(fake.assertMissing('made.txt'), (error: Error) => error.name === 'AssertionError' && error.message.includes('made.txt') && error.message.includes('main'))
    assert.ok((await stat(fakeRoot)).isDirectory())
    await fake.cleanup()
    assert.equal(await stat(fakeRoot).then(() => true, () => false), false, 'the temporary directory is removed')
    assert.equal(manager.disk(), before)
    assert.equal(await manager.disk().text('real.txt'), 'real')
  })
})

test('fake(name) fakes only the named disk, and the manager names are unchanged', async () => {
  await withDisk(async (_fs, dir) => {
    const manager = createStorageManager({ default: 'a', disks: { a: local({ root: join(dir, 'a') }), b: local({ root: join(dir, 'b') }) } })
    const fake = await manager.fake('b')
    assert.deepEqual(manager.names, ['a', 'b'])
    await manager.disk('b').put('x.txt', 'x')
    await fake.assertExists('x.txt')
    await fake.cleanup()
  })
})

test('scoped, readOnly and filesystem forward verifyTemporaryUrl against the local disk', async () => {
  await withDisk(async (_fs, dir) => {
    const base = local({ root: join(dir, 'signed'), baseUrl: 'https://files.example', signingKey: 'test-secret' })
    const tenantA = scoped(base, 'tenants/a')
    const tenantB = scoped(base, 'tenants/b')

    const linkA = new URL(await tenantA.temporaryUrl('doc.txt', 60))
    const expiresA = Number(linkA.searchParams.get('expires'))
    const sigA = linkA.searchParams.get('signature') ?? ''

    const linkB = new URL(await tenantB.temporaryUrl('doc.txt', 60))
    const expiresB = Number(linkB.searchParams.get('expires'))
    const sigB = linkB.searchParams.get('signature') ?? ''

    assert.equal(tenantA.verifyTemporaryUrl?.('doc.txt', expiresA, sigA), true)
    assert.equal(tenantA.verifyTemporaryUrl?.('doc.txt', expiresB, sigB), false, 'a URL from another prefix must not verify')
    assert.equal(tenantA.verifyTemporaryUrl?.('../b/doc.txt', expiresB, sigB), false)

    assert.equal(readOnly(base).verifyTemporaryUrl?.('tenants/a/doc.txt', expiresA, sigA), true)
    assert.equal(filesystem(tenantA).verifyTemporaryUrl?.('doc.txt', expiresA, sigA), true)
    assert.equal(filesystem(tenantA).scoped('sub').verifyTemporaryUrl?.('x.txt', expiresA, sigA), false)
  })
})
