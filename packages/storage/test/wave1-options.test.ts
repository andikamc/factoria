import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { contentDisposition, filesystem, local, mimeTypeOf, s3 } from '../src/index.ts'

async function withDisk(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-wave1-'))
  try {
    await run(dir)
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

describe('exports', () => {
  it('contentDisposition keeps its exact output', () => {
    assert.equal(contentDisposition('attachment', 'Laporan Absensi (1).xlsx'), "attachment; filename=\"Laporan Absensi (1).xlsx\"; filename*=UTF-8''Laporan%20Absensi%20%281%29.xlsx")
    assert.equal(contentDisposition('inline', 'a"b\\c.txt'), "inline; filename=\"a_b_c.txt\"; filename*=UTF-8''a%22b%5Cc.txt")
  })

  it('mimeTypeOf maps known extensions and returns undefined otherwise', () => {
    assert.equal(mimeTypeOf('reports/2026.PDF'), 'application/pdf')
    assert.equal(mimeTypeOf('exports/2026.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    assert.equal(mimeTypeOf('notes.unknownext'), undefined)
    assert.equal(mimeTypeOf('README'), undefined)
  })
})

describe('copy and move with visibility', () => {
  it('without visibility a local copy is still 0o600', () =>
    withDisk(async (dir) => {
      const disk = filesystem(local({ root: join(dir, 'root') }))
      await disk.put('src.txt', 'x', { visibility: 'public' })
      await disk.copy('src.txt', 'copy.txt')
      assert.equal((await stat(join(dir, 'root', 'copy.txt'))).mode & 0o777, 0o600)
    }))

  it('a local copy with visibility public sets mode 0o644', () =>
    withDisk(async (dir) => {
      const disk = filesystem(local({ root: join(dir, 'root') }))
      await disk.put('src.txt', 'x')
      await disk.copy('src.txt', 'copy.txt', { visibility: 'public' })
      assert.equal((await stat(join(dir, 'root', 'copy.txt'))).mode & 0o777, 0o644)
    }))

  it('a local move with visibility public sets mode 0o644 on the target', () =>
    withDisk(async (dir) => {
      const disk = filesystem(local({ root: join(dir, 'root') }))
      await disk.put('src.txt', 'x')
      await disk.move('src.txt', 'moved/m.txt', { visibility: 'public' })
      assert.equal((await stat(join(dir, 'root', 'moved', 'm.txt'))).mode & 0o777, 0o644)
    }))

  it('the scoped wrapper forwards visibility to the disk', () =>
    withDisk(async (dir) => {
      const root = filesystem(local({ root: join(dir, 'root') }))
      await root.put('box/src.txt', 'x')
      await root.scoped('box').copy('src.txt', 'copy.txt', { visibility: 'public' })
      assert.equal((await stat(join(dir, 'root', 'box', 'copy.txt'))).mode & 0o777, 0o644)
    }))

  it('the fallback copy path (no native copy) forwards visibility through put', async () => {
    const seen: unknown[] = []
    const disk = {
      visibility: 'private' as const,
      async put(_path: string, _contents: unknown, options?: unknown) {
        seen.push(options)
      },
      async stream() {
        return new Response('x').body as ReadableStream<Uint8Array>
      },
      async get() {
        return new Uint8Array()
      },
      async exists() {
        return true
      },
      async delete() {},
      url: (path: string) => path,
      async temporaryUrl(path: string) {
        return path
      },
    }
    await filesystem(disk).copy('a.txt', 'b.txt', { visibility: 'public' })
    assert.deepEqual(seen, [{ visibility: 'public' }])
  })

  it('S3 copy sends x-amz-acl only when visibility is given', async () => {
    const requests: Headers[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push(new Headers(init?.headers))
      return new Response('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>', { status: 200 })
    }
    const disk = s3({ endpoint: 'https://s3.example.test', bucket: 'bkt', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true, fetch: fetchImpl, now: () => new Date('2026-11-23T00:00:00Z') })
    await disk.copy('a.txt', 'b.txt')
    await disk.copy('a.txt', 'c.txt', { visibility: 'public' })
    await disk.copy('a.txt', 'd.txt', { visibility: 'private' })
    assert.equal(requests[0]?.get('x-amz-acl'), null)
    assert.equal(requests[1]?.get('x-amz-acl'), 'public-read')
    assert.equal(requests[2]?.get('x-amz-acl'), 'private')
  })

  it('S3 move sends x-amz-acl on its copy step', async () => {
    const requests: { method: string; acl: string | null }[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ method: init?.method ?? 'GET', acl: new Headers(init?.headers).get('x-amz-acl') })
      return new Response(init?.method === 'PUT' ? '<CopyObjectResult/>' : null, { status: init?.method === 'PUT' ? 200 : 204 })
    }
    const disk = s3({ endpoint: 'https://s3.example.test', bucket: 'bkt', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true, fetch: fetchImpl, now: () => new Date('2026-11-23T00:00:00Z') })
    await disk.move('old.txt', 'new.txt', { visibility: 'public' })
    assert.deepEqual(requests, [
      { method: 'PUT', acl: 'public-read' },
      { method: 'DELETE', acl: null },
    ])
  })
})

describe('download and response options', () => {
  it('contentType replaces the sniffed type and cacheControl is set', () =>
    withDisk(async (dir) => {
      const disk = filesystem(local({ root: join(dir, 'root') }))
      await disk.put('exports/2026.txt', 'hello')
      const response = await disk.download('exports/2026.txt', undefined, { contentType: 'application/x-custom', cacheControl: 'max-age=60' })
      assert.equal(response.headers.get('content-type'), 'application/x-custom')
      assert.equal(response.headers.get('cache-control'), 'max-age=60')
    }))

  it('without options the headers are unchanged', () =>
    withDisk(async (dir) => {
      const disk = filesystem(local({ root: join(dir, 'root') }))
      await disk.put('exports/2026.txt', 'hello')
      const response = await disk.response('exports/2026.txt')
      assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8')
      assert.equal(response.headers.get('cache-control'), null)
      assert.equal(response.headers.get('content-disposition'), 'inline; filename="2026.txt"; filename*=UTF-8\'\'2026.txt')
    }))

  it('caller headers are applied, but the framework headers cannot be dropped or overridden', () =>
    withDisk(async (dir) => {
      const disk = filesystem(local({ root: join(dir, 'root') }))
      await disk.put('exports/2026.txt', 'hello')
      const response = await disk.download('exports/2026.txt', 'x.txt', {
        headers: { 'x-team': 'finance', 'content-disposition': 'inline', 'x-content-type-options': 'sniff', 'content-length': '999' },
      })
      assert.equal(response.headers.get('x-team'), 'finance')
      assert.equal(response.headers.get('content-disposition'), 'attachment; filename="x.txt"; filename*=UTF-8\'\'x.txt')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(response.headers.get('content-length'), '5')
    }))

  it('a CR, LF or NUL in contentType, cacheControl or a header is refused with FCT_E104', () =>
    withDisk(async (dir) => {
      const disk = filesystem(local({ root: join(dir, 'root') }))
      await disk.put('exports/2026.txt', 'hello')
      await rejectsWith(disk.download('exports/2026.txt', undefined, { contentType: 'text/plain\r\nx-evil: 1' }), 'FCT_E104')
      await rejectsWith(disk.download('exports/2026.txt', undefined, { cacheControl: 'max-age=1\nx-evil: 1' }), 'FCT_E104')
      await rejectsWith(disk.response('exports/2026.txt', undefined, { cacheControl: 'max-age=1\u0000' }), 'FCT_E104')
      await rejectsWith(disk.download('exports/2026.txt', undefined, { headers: { 'x-team': 'a\rb' } }), 'FCT_E104')
      await rejectsWith(disk.download('exports/2026.txt', undefined, { headers: [['x-team', 'a\nb']] }), 'FCT_E104')
    }))
})

describe('S3 cacheControl', () => {
  it('sends Cache-Control on a single PUT and on CreateMultipartUpload, and refuses CR, LF and NUL', async () => {
    const requests: { method: string; search: string; cache: string | null }[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      requests.push({ method: init?.method ?? 'GET', search: url.search, cache: new Headers(init?.headers).get('cache-control') })
      if (url.searchParams.has('uploads')) return new Response('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>', { status: 200 })
      return new Response('', { status: 200, headers: { etag: '"e"' } })
    }
    const disk = s3({ endpoint: 'https://s3.example.test', bucket: 'bkt', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true, fetch: fetchImpl, now: () => new Date('2026-11-23T00:00:00Z'), multipartThreshold: 1024 })
    await disk.put('small.txt', 'x', { cacheControl: 'max-age=3600' })
    assert.equal(requests[0]?.cache, 'max-age=3600')

    requests.length = 0
    await disk.put('big.bin', new Uint8Array(4096), { cacheControl: 'max-age=3600' })
    const create = requests.find((request) => request.search.includes('uploads'))
    assert.equal(create?.cache, 'max-age=3600')

    requests.length = 0
    await rejectsWith(disk.put('bad.txt', 'x', { cacheControl: 'no-cache\r\nx-evil: 1' }), 'FCT_E104')
    await rejectsWith(disk.put('bad.txt', 'x', { cacheControl: 'no-cache\u0000' }), 'FCT_E104')
    assert.equal(requests.length, 0)
  })
})
