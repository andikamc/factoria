import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createWriteStream } from '@factoria-js/support/fs'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { after, before, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { s3, signRequest } from '../src/index.ts'
import type { S3DiskOptions, StreamingDisk } from '../src/index.ts'
import { EMPTY_PAYLOAD_SHA256 } from '../src/sigv4.ts'
import { minioUnavailable, startMinio } from './minio.ts'
import type { Minio } from './minio.ts'

const MIB = 1024 * 1024
const BUCKET = 'factoria-test'
const skip = await minioUnavailable()

/** Deterministic bytes, generated chunk by chunk, never held whole. */
function generated(size: number, seed: number): { stream(): ReadableStream<Uint8Array>; sha256(): string } {
  const chunk = 1024 * 1024
  const blocks = Math.ceil(size / chunk)
  const block = (index: number): Uint8Array => {
    const out = new Uint8Array(Math.min(chunk, size - index * chunk))
    let state = (seed * 2_654_435_761 + index * 40_503) >>> 0
    for (let at = 0; at < out.length; at++) {
      state = (state * 1_103_515_245 + 12_345) >>> 0
      out[at] = state >>> 24
    }
    return out
  }
  return {
    stream() {
      let index = 0
      return new ReadableStream<Uint8Array>({ pull: (controller) => (index >= blocks ? controller.close() : controller.enqueue(block(index++))) })
    },
    sha256() {
      const hash = createHash('sha256')
      for (let index = 0; index < blocks; index++) hash.update(block(index))
      return hash.digest('hex')
    },
  }
}

describe('s3 disk against a real MinIO', { skip: skip === undefined ? false : `MinIO tests skipped: ${skip}` }, () => {
  let minio: Minio
  let dir: string
  const requests: string[] = []

  /** Every request the disk sends is recorded (method + query keys), then sent with the global fetch. */
  const recording: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    requests.push(`${init?.method ?? 'GET'} ${[...url.searchParams.keys()].join('&')}`.trim())
    return fetch(input, init)
  }
  const diskOptions = (extra: Partial<S3DiskOptions> = {}): S3DiskOptions => ({
    endpoint: minio.endpoint,
    bucket: BUCKET,
    region: 'us-east-1',
    accessKeyId: minio.accessKeyId,
    secretAccessKey: minio.secretAccessKey,
    forcePathStyle: true,
    ...extra,
  })

  /** A signed raw request for calls the disk does not expose (create bucket, list uploads). */
  async function signed(method: string, path: string, query = ''): Promise<Response> {
    const url = new URL(`${minio.endpoint}/${BUCKET}${path}${query === '' ? '' : `?${query}`}`)
    const signature = signRequest({ method, url, payloadHash: EMPTY_PAYLOAD_SHA256, date: new Date(), credentials: { accessKeyId: minio.accessKeyId, secretAccessKey: minio.secretAccessKey, region: 'us-east-1', service: 's3' } })
    return fetch(url, { method, headers: { ...signature.headers, authorization: signature.authorization } })
  }

  const inProgressUploads = async (): Promise<number> => {
    const response = await signed('GET', '/', 'uploads=')
    const xml = await response.text()
    assert.equal(response.status, 200, xml)
    return [...xml.matchAll(/<Upload>/g)].length
  }

  before(async () => {
    minio = await startMinio()
    dir = await mkdtemp(join(tmpdir(), 'fct-minio-'))
    const created = await signed('PUT', '')
    assert.equal(created.status, 200, await created.text())
  })

  after(async () => {
    await minio?.stop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  })

  it('a 64 MiB generated stream round-trips byte-identically through a multipart upload', async () => {
    const source = generated(64 * MIB + 777, 11)
    const disk: StreamingDisk = s3(diskOptions())
    const started = Date.now()
    await disk.put('big/round-trip.bin', source.stream(), { contentType: 'application/octet-stream' })
    const uploadMs = Date.now() - started
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of await disk.stream('big/round-trip.bin')) {
      hash.update(chunk)
      size += chunk.byteLength
    }
    assert.equal(size, 64 * MIB + 777)
    assert.equal(hash.digest('hex'), source.sha256())
    // MinIO marks multipart objects with an ETag of the form "<md5>-<parts>".
    const head = await signed('HEAD', '/big/round-trip.bin')
    assert.match(head.headers.get('etag') ?? '', /-9"$/, 'nine 8 MiB parts')
    assert.equal(await inProgressUploads(), 0)
    console.log(`minio: 64 MiB stream uploaded in ${uploadMs} ms`)
  })

  it('a part whose connection is reset is retried once: no object and no in-progress upload remain when both attempts fail', async () => {
    let parts = 0
    // Let CreateMultipartUpload and two parts through; the third part's first attempt is reset, and so
    // is its retry, so the upload still fails and is aborted.
    const flaky: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.searchParams.has('partNumber') && ++parts >= 3 && parts <= 4) throw new TypeError('fetch failed: connection reset')
      return fetch(input, init)
    }
    const disk = s3(diskOptions({ fetch: flaky, concurrency: 1, partSize: 5 * MIB }))
    let caught: unknown
    try {
      await disk.put('broken/upload.bin', generated(40 * MIB, 3).stream())
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught), String(caught))
    assert.equal(caught.code, 'FCT_E125')
    assert.equal(caught.meta.aborted, true)
    assert.equal(await s3(diskOptions()).exists('broken/upload.bin'), false, 'no object')
    assert.equal(await inProgressUploads(), 0, 'no in-progress multipart upload (ListMultipartUploads)')
  })

  it('an object stored with a Content-Disposition keeps the download file name (single PUT and multipart)', async () => {
    const disposition = 'attachment; filename="Laporan Absensi (1).xlsx"'
    const disk = s3(diskOptions())
    await disk.put('downloads/small.xlsx', new TextEncoder().encode('small export'), { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', contentDisposition: disposition })
    await disk.put('downloads/big.xlsx', generated(6 * MIB, 5).stream(), { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', contentDisposition: disposition })
    const small = await signed('HEAD', '/downloads/small.xlsx')
    assert.equal(small.headers.get('content-disposition'), disposition)
    const big = await signed('HEAD', '/downloads/big.xlsx')
    assert.equal(big.headers.get('content-disposition'), disposition)
  })

  it('a part whose connection is reset once is retried and the upload completes', async () => {
    let parts = 0
    const flaky: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.searchParams.has('partNumber') && ++parts === 3) throw new TypeError('fetch failed: connection reset')
      return fetch(input, init)
    }
    const disk = s3(diskOptions({ fetch: flaky, concurrency: 1, partSize: 5 * MIB }))
    const source = generated(40 * MIB, 4)
    await disk.put('downloads/retry.bin', source.stream())
    assert.equal(await s3(diskOptions()).exists('downloads/retry.bin'), true, 'the object was stored')
    assert.equal(await inProgressUploads(), 0, 'no in-progress multipart upload')
  })

  it('a disposition with a line break is refused before any request', async () => {
    const disk = s3(diskOptions())
    let caught: unknown
    try {
      await disk.put('downloads/bad.txt', 'x', { contentDisposition: 'attachment; filename="a.txt"\r\ncontent-type: text/plain' })
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught) && caught.code === 'FCT_E104', String(caught))
    assert.equal(await s3(diskOptions()).exists('downloads/bad.txt'), false)
  })

  it('aborting mid-upload leaves no object and no in-progress upload', async () => {
    const controller = new AbortController()
    const disk = s3(diskOptions({ partSize: 5 * MIB, concurrency: 1 }))
    const upload = disk.put('downloads/cancelled.bin', generated(40 * MIB, 9).stream(), { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 250))
    controller.abort(new Error('the export was cancelled'))
    let caught: unknown
    try {
      await upload
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught) && caught.code === 'FCT_E125', String(caught))
    // The SDK meta of the error the abort produced carries the reason; the S3 side sees an aborted upload.
    assert.equal(caught.meta.reason, 'aborted')
    assert.equal(caught.meta.aborted, true)
    assert.equal(caught.meta.aborted, true)
    assert.equal(await s3(diskOptions()).exists('downloads/cancelled.bin'), false)
    assert.equal(await inProgressUploads(), 0)
  })

  it('a source stream that fails mid-way also aborts', async () => {
    let sent = 0
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 20 * MIB) return controller.error(new Error('the export query died'))
        controller.enqueue(new Uint8Array(MIB).fill(1))
        sent += MIB
      },
    })
    let caught: unknown
    try {
      await s3(diskOptions({ partSize: 5 * MIB })).put('broken/source.bin', failing)
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught) && caught.code === 'FCT_E125', String(caught))
    assert.equal(await s3(diskOptions()).exists('broken/source.bin'), false)
    assert.equal(await inProgressUploads(), 0)
  })

  it('putFile streams a local file', async () => {
    const source = generated(19 * MIB + 5, 5)
    const file = join(dir, 'export.bin')
    await pipeline(source.stream(), createWriteStream(file))
    const disk = s3(diskOptions())
    await disk.putFile('files/export.bin', file, { contentType: 'application/octet-stream' })
    const hash = createHash('sha256')
    for await (const chunk of await disk.stream('files/export.bin')) hash.update(chunk)
    assert.equal(hash.digest('hex'), source.sha256())
    assert.equal(await inProgressUploads(), 0)
  })

  it('copy, move, stat, list and deleteDirectory round-trip against MinIO', async () => {
    const disk = s3(diskOptions())
    await disk.put('ops/src/a.txt', 'alpha', { contentType: 'text/plain' })
    await disk.copy('ops/src/a.txt', 'ops/dst/b.txt')
    assert.equal(new TextDecoder().decode(await disk.get('ops/dst/b.txt')), 'alpha')
    await disk.move('ops/dst/b.txt', 'ops/moved/c.txt')
    assert.equal(await disk.exists('ops/dst/b.txt'), false)
    const info = await disk.stat('ops/moved/c.txt')
    assert.equal(info.size, 5)
    assert.equal(info.contentType, 'text/plain')
    const entries: string[] = []
    for await (const entry of disk.list('ops', { recursive: true })) entries.push(`${entry.type}:${entry.path}`)
    assert.ok(entries.includes('file:ops/src/a.txt') && entries.includes('file:ops/moved/c.txt'), entries.join(', '))
    await disk.deleteDirectory('ops')
    assert.equal(await disk.exists('ops/src/a.txt'), false)
    assert.equal(await disk.exists('ops/moved/c.txt'), false)
  })

  it('a small put is still exactly one PUT', async () => {
    requests.length = 0
    const disk = s3(diskOptions({ fetch: recording }))
    await disk.put('small/hello.txt', 'hello, minio', { contentType: 'text/plain' })
    assert.deepEqual(requests, ['PUT'])
    assert.equal(new TextDecoder().decode(await disk.get('small/hello.txt')), 'hello, minio')
    requests.length = 0
    await disk.put('small/stream.txt', new Blob(['streamed but small']).stream() as ReadableStream<Uint8Array>)
    assert.deepEqual(requests, ['PUT'], 'a small stream is one PUT too')
  })
})
