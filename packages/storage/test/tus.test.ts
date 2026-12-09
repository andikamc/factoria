import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { local, storage, tusUploads } from '../src/index.ts'
import type { TusOptions, TusRoutes, TusUpload } from '../src/index.ts'

type App = Awaited<ReturnType<typeof createTestApp>>

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
const TUS = { 'tus-resumable': '1.0.0' }
const OFFSET = 'application/offset+octet-stream'

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

/** Mounts the tus routes on a real kernel and runs `run` against it. */
async function withTus(
  options: Partial<Pick<TusOptions, 'maxSize' | 'expireMs' | 'accept' | 'onComplete'>>,
  run: (ctx: { tus: TusRoutes; disk: ReturnType<typeof local>; app: App; temp: string }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-tus-'))
  const temp = join(dir, 'spool')
  const disk = local({ root: join(dir, 'private') })
  const tus = tusUploads({ ...options, disk, maxSize: options.maxSize ?? 1024 * 1024, tempDir: temp })
  const app = await createTestApp({
    plugins: [http(), storage({ default: 'private', disks: { private: disk } })],
    routes: (router) => tus.register(router, '/files'),
  })
  try {
    await run({ tus, disk, app, temp })
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
}

/** Creates an upload and returns its id from the Location header. */
async function create(app: App, length: number | null, extra: Record<string, string> = {}): Promise<string> {
  const headers: Record<string, string> = { ...TUS, ...extra }
  if (length !== null) headers['upload-length'] = String(length)
  const response = await app.http.request('POST', '/files', { headers })
  assert.equal(response.status, 201)
  const location = response.headers.get('location')
  assert.ok(location !== null)
  return location.slice(location.lastIndexOf('/') + 1)
}

function patch(app: App, id: string, offset: number, body: Uint8Array, extra: Record<string, string> = {}) {
  return app.http.request('PATCH', `/files/${id}`, { headers: { ...TUS, 'content-type': OFFSET, 'upload-offset': String(offset), ...extra }, body: body as Uint8Array<ArrayBuffer> })
}

/** A request body that delivers `chunk` on the first pull, then holds open until `release` is called. */
function heldBody(chunk: Uint8Array): { body: ReadableStream<Uint8Array>; release: () => void } {
  let close: (() => void) | undefined
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(chunk)
        return
      }
      return new Promise<void>((resolve) => {
        close = () => {
          controller.close()
          resolve()
        }
      })
    },
  })
  return { body, release: () => close?.() }
}

describe('tusUploads', () => {
  it('answers OPTIONS with the version, extensions, max size and checksum algorithms', () =>
    withTus({ maxSize: 5000 }, async ({ app }) => {
      const response = await app.http.request('OPTIONS', '/files')
      assert.equal(response.status, 204)
      assert.equal(response.headers.get('tus-version'), '1.0.0')
      assert.equal(response.headers.get('tus-extension'), 'creation,creation-with-upload,expiration,termination,checksum')
      assert.equal(response.headers.get('tus-max-size'), '5000')
      assert.equal(response.headers.get('tus-checksum-algorithm'), 'sha1,sha256,md5')
    }))

  it('requires Tus-Resumable on every request except OPTIONS', () =>
    withTus({}, async ({ app }) => {
      const response = await app.http.request('POST', '/files', { headers: { 'upload-length': '3' } })
      assert.equal(response.status, 412)
    }))

  it('uploads in three PATCH chunks and completes on local disk with the spooled bytes', () =>
    withTus({}, async ({ app, disk }) => {
      const id = await create(app, PNG.byteLength)
      const third = Math.floor(PNG.byteLength / 3)
      const parts = [PNG.subarray(0, third), PNG.subarray(third, third * 2), PNG.subarray(third * 2)]
      let offset = 0
      for (const part of parts) {
        const response = await patch(app, id, offset, part)
        assert.equal(response.status, 204)
        offset += part.byteLength
        assert.equal(response.headers.get('upload-offset'), String(offset))
      }
      assert.deepEqual(await disk.get(`tus/${id}`), PNG)
    }))

  it('reports the offset with HEAD and no-store, and removes the staging copy on completion', () =>
    withTus({}, async ({ app, temp }) => {
      const id = await create(app, 10)
      await patch(app, id, 0, new Uint8Array(4))
      const head = await app.http.request('HEAD', `/files/${id}`, { headers: TUS })
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('upload-offset'), '4')
      assert.equal(head.headers.get('upload-length'), '10')
      assert.equal(head.headers.get('cache-control'), 'no-store')
      await patch(app, id, 4, new Uint8Array(6))
      await assert.rejects(stat(join(temp, 'fct-tus', id)), { code: 'ENOENT' })
    }))

  it('keeps partial bytes when a PATCH is aborted and resumes from the reported offset', () =>
    withTus({}, async ({ app, disk }) => {
      const id = await create(app, PNG.byteLength)
      // The first chunk is delivered on the first pull; the stream errors on the next one, so the bytes are read first.
      let sent = false
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true
            controller.enqueue(PNG.subarray(0, 10))
            return
          }
          controller.error(new Error('connection reset'))
        },
      })
      const kernel = await app.kernel()
      const failed = await kernel.fetch(new Request(`http://localhost/files/${id}`, { method: 'PATCH', headers: { ...TUS, 'content-type': OFFSET, 'upload-offset': '0' }, body: broken, duplex: 'half' } as RequestInit))
      assert.notEqual(failed.status, 204)
      const head = await app.http.request('HEAD', `/files/${id}`, { headers: TUS })
      assert.equal(head.headers.get('upload-offset'), '10')
      const resumed = await patch(app, id, 10, PNG.subarray(10))
      assert.equal(resumed.status, 204)
      assert.deepEqual(await disk.get(`tus/${id}`), PNG)
    }))

  it('refuses a second PATCH while the first is still writing with 409, then completes the first', () =>
    withTus({}, async ({ app, disk }) => {
      const id = await create(app, 4)
      const held = heldBody(new Uint8Array([1, 2]))
      const kernel = await app.kernel()
      const first = kernel.fetch(new Request(`http://localhost/files/${id}`, { method: 'PATCH', headers: { ...TUS, 'content-type': OFFSET, 'upload-offset': '0' }, body: held.body, duplex: 'half' } as RequestInit))
      // Wait until the first request has taken the lock and written its chunk.
      for (let i = 0; i < 200; i++) {
        const head = await app.http.request('HEAD', `/files/${id}`, { headers: TUS })
        if (head.headers.get('upload-offset') === '2') break
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      const second = await patch(app, id, 2, new Uint8Array([3, 4]))
      assert.equal(second.status, 409)
      held.release()
      const done = await first
      assert.equal(done.status, 204)
      // The first request wrote 2 of the 4 declared bytes, so the upload is not complete yet.
      await assert.rejects(disk.get(`tus/${id}`), { code: 'FCT_E105' })
      const rest = await patch(app, id, 2, new Uint8Array([3, 4]))
      assert.equal(rest.status, 204)
      assert.deepEqual(await disk.get(`tus/${id}`), new Uint8Array([1, 2, 3, 4]))
    }))

  it('answers an expired upload with 410 and prune removes it', () =>
    withTus({ expireMs: 1 }, async ({ app, tus, temp }) => {
      const id = await create(app, 4)
      await new Promise((resolve) => setTimeout(resolve, 20))
      const head = await app.http.request('HEAD', `/files/${id}`, { headers: TUS })
      assert.equal(head.status, 410)
      assert.equal(await tus.pruneExpired(), 1)
      await assert.rejects(stat(join(temp, 'fct-tus', id)), { code: 'ENOENT' })
    }))

  it('terminates an upload with DELETE and removes its staging files', () =>
    withTus({}, async ({ app, temp }) => {
      const id = await create(app, 4)
      const response = await app.http.request('DELETE', `/files/${id}`, { headers: TUS })
      assert.equal(response.status, 204)
      await assert.rejects(stat(join(temp, 'fct-tus', id)), { code: 'ENOENT' })
      assert.equal((await app.http.request('HEAD', `/files/${id}`, { headers: TUS })).status, 404)
    }))

  it('refuses a malformed upload id (encoded slash) before it reaches the upload store', () =>
    withTus({}, async ({ app }) => {
      const response = await app.http.request('HEAD', '/files/..%2F..%2Fetc', { headers: TUS })
      assert.equal(response.status, 400)
    }))

  it('answers a well-formed but unknown upload id with 404', () =>
    withTus({}, async ({ app }) => {
      const response = await app.http.request('HEAD', '/files/AAAAAAAAAAAAAAAAAAAAAA', { headers: TUS })
      assert.equal(response.status, 404)
    }))

  it('refuses a completed upload whose sniffed type is not accepted with 415', () =>
    withTus({ accept: ['application/pdf'] }, async ({ app, disk }) => {
      const id = await create(app, PNG.byteLength)
      const response = await patch(app, id, 0, PNG)
      assert.equal(response.status, 415)
      await assert.rejects(disk.get(`tus/${id}`), { code: 'FCT_E105' })
    }))

  it('answers an unsupported Content-Type on PATCH with 415', () =>
    withTus({}, async ({ app }) => {
      const id = await create(app, 4)
      const response = await app.http.request('PATCH', `/files/${id}`, { headers: { ...TUS, 'content-type': 'text/plain', 'upload-offset': '0' }, body: new Uint8Array(4) })
      assert.equal(response.status, 415)
    }))

  it('answers a malformed Upload-Metadata key with 400', () =>
    withTus({}, async ({ app }) => {
      const response = await app.http.request('POST', '/files', { headers: { ...TUS, 'upload-length': '3', 'upload-metadata': 'bad\u0001key ' + b64('x') } })
      assert.equal(response.status, 400)
    }))

  it('decodes Upload-Metadata into the completion callback', async () => {
    const seen: TusUpload[] = []
    await withTus(
      {
        onComplete: async (upload) => {
          seen.push(upload)
        },
      },
      async ({ app }) => {
        const id = await create(app, 2, { 'upload-metadata': `filename ${b64('a.bin')},type ${b64('image/png')},empty` })
        await patch(app, id, 0, new Uint8Array([1, 2]))
        assert.deepEqual(seen.at(-1)?.metadata, { filename: 'a.bin', type: 'image/png', empty: '' })
      },
    )
  })

  it('creates a deferred-length upload and completes it once the length is declared', () =>
    withTus({}, async ({ app, disk }) => {
      const response = await app.http.request('POST', '/files', { headers: { ...TUS, 'upload-defer-length': '1' } })
      assert.equal(response.status, 201)
      const id = (response.headers.get('location') ?? '').slice(-22)
      const first = await patch(app, id, 0, new Uint8Array([1, 2]))
      assert.equal(first.status, 204)
      assert.equal(first.headers.get('upload-length'), null)
      const declared = await patch(app, id, 2, new Uint8Array([3, 4]), { 'upload-length': '4' })
      assert.equal(declared.status, 204)
      assert.deepEqual(await disk.get(`tus/${id}`), new Uint8Array([1, 2, 3, 4]))
    }))

  it('completes an upload sent with creation-with-upload in the POST body', () =>
    withTus({}, async ({ app, disk }) => {
      const response = await app.http.request('POST', '/files', {
        headers: { ...TUS, 'upload-length': String(PNG.byteLength), 'content-type': OFFSET },
        body: PNG as Uint8Array<ArrayBuffer>,
      })
      assert.equal(response.status, 201)
      const id = (response.headers.get('location') ?? '').slice(-22)
      assert.deepEqual(await disk.get(`tus/${id}`), PNG)
    }))

  it('verifies a matching sha1 and md5 Upload-Checksum and refuses a wrong one with 460', () =>
    withTus({}, async ({ app }) => {
      const id = await create(app, 4)
      const bytes = new Uint8Array([9, 8, 7, 6])
      const wrong = createHash('sha1').update('other').digest('base64')
      assert.equal((await patch(app, id, 0, bytes.subarray(0, 2), { 'upload-checksum': `sha1 ${wrong}` })).status, 460)
      const md5 = createHash('md5').update(bytes.subarray(0, 2)).digest('base64')
      assert.equal((await patch(app, id, 0, bytes.subarray(0, 2), { 'upload-checksum': `md5 ${md5}` })).status, 204)
    }))

  it('refuses a PATCH whose Upload-Offset is not the current offset with 409', () =>
    withTus({}, async ({ app }) => {
      const id = await create(app, 8)
      const response = await patch(app, id, 3, new Uint8Array(2))
      assert.equal(response.status, 409)
    }))

  it('refuses a chunk whose Upload-Checksum does not match with 460 and keeps the offset', () =>
    withTus({}, async ({ app }) => {
      const id = await create(app, 4)
      const bad = createHash('sha256').update('other').digest('base64')
      const response = await patch(app, id, 0, new Uint8Array([1, 2, 3, 4]), { 'upload-checksum': `sha256 ${bad}` })
      assert.equal(response.status, 460)
      const head = await app.http.request('HEAD', `/files/${id}`, { headers: TUS })
      assert.equal(head.headers.get('upload-offset'), '0')
    }))

  it('refuses a body over the declared size and the server maximum with 413', () =>
    withTus({ maxSize: 6 }, async ({ app }) => {
      const tooBig = await app.http.request('POST', '/files', { headers: { ...TUS, 'upload-length': '7' } })
      assert.equal(tooBig.status, 413)
      const id = await create(app, 4)
      const response = await patch(app, id, 0, new Uint8Array(5))
      assert.equal(response.status, 413)
    }))

  it('keeps completed bytes on disk after a prune of other uploads', () =>
    withTus({}, async ({ app, disk, tus }) => {
      const id = await create(app, PNG.byteLength)
      await patch(app, id, 0, PNG)
      assert.equal(await tus.pruneExpired(), 0)
      assert.deepEqual(await disk.get(`tus/${id}`), PNG)
    }))
})
