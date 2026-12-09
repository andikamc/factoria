import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, stat } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { local, storage, storeUploads } from '../src/index.ts'
import type { StoredUploads, StreamingUploadOptions } from '../src/index.ts'

const BOUNDARY = '----factoria-upload-options'
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])

function multipart(name: string, filename: string, bytes: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\n\r\n`)
  const tail = new TextEncoder().encode(`\r\n--${BOUNDARY}--\r\n`)
  return new Uint8Array([...head, ...bytes, ...tail])
}

async function withApp(disk: ReturnType<typeof local>, options: Partial<StreamingUploadOptions>, run: (post: (body: Uint8Array) => Promise<{ status: number; body: StoredUploads & { code?: string } }>) => Promise<void>): Promise<void> {
  const app = await createTestApp({
    plugins: [http(), storage({ default: 'private', disks: { private: disk } })],
    routes: (router) => {
      router.post('/uploads', { bodyLimit: 16 * 1024 * 1024 }, async (ctx) => storeUploads(ctx, { disk, maxBytes: 1024 * 1024, allowedTypes: ['image/png'], ...options }))
    },
  })
  try {
    await run(async (body) => {
      const response = await app.http.post('/uploads', { headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: body as Uint8Array<ArrayBuffer> })
      return { status: response.status, body: response.json<StoredUploads & { code?: string }>() }
    })
  } finally {
    await app.close()
  }
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-upload-options-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('key() chooses the stored path under the directory', async () => {
  await withDir(async (dir) => {
    const disk = local({ root: join(dir, 'private') })
    await withApp(disk, { key: ({ field }) => `avatars/${field}.png` }, async (post) => {
      const answer = await post(multipart('avatar', 'me.png', PNG))
      assert.equal(answer.status, 200)
      assert.equal(answer.body.files[0]?.path, 'uploads/avatars/avatar.png')
      assert.deepEqual(await disk.get('uploads/avatars/avatar.png'), PNG)
    })
  })
})

test('key() that escapes the directory, is absolute or is empty is refused and nothing is left on disk', async () => {
  await withDir(async (dir) => {
    const disk = local({ root: join(dir, 'private') })
    const keys: Array<(file: { field: string }) => string> = [() => '../../escape.png', () => '/etc/x.png', () => '', () => '.', () => 'a/../../b.png']
    for (const key of keys) {
      await withApp(disk, { key }, async (post) => {
        const answer = await post(multipart('f', 'a.png', PNG))
        assert.equal(answer.status, 422)
        assert.equal(answer.body.code, 'FCT_E104')
      })
    }
    assert.deepEqual(await readdir(join(dir, 'private')).catch(() => []), [], 'no file was written')
  })
})

test('the default key is still <uuid>.<extension> under uploads/', async () => {
  await withDir(async (dir) => {
    await withApp(local({ root: join(dir, 'private') }), {}, async (post) => {
      const answer = await post(multipart('f', 'a.png', PNG))
      assert.match(answer.body.files[0]?.path ?? '', /^uploads\/[0-9a-f-]{36}\.png$/)
    })
  })
})

test('visibility public is forwarded to put: the local file is mode 0o644', async () => {
  await withDir(async (dir) => {
    const disk = local({ root: join(dir, 'private'), visibility: 'private' })
    await withApp(disk, { visibility: 'public', key: () => 'pub/a.png' }, async (post) => {
      assert.equal((await post(multipart('f', 'a.png', PNG))).status, 200)
      assert.equal((await stat(join(dir, 'private', 'uploads/pub/a.png'))).mode & 0o777, 0o644)
    })
  })
})

test('signal is forwarded to put: an aborted upload stores nothing', async () => {
  await withDir(async (dir) => {
    const disk = local({ root: join(dir, 'private') })
    const controller = new AbortController()
    controller.abort()
    await withApp(disk, { signal: controller.signal }, async (post) => {
      const answer = await post(multipart('f', 'a.png', PNG))
      assert.notEqual(answer.status, 200)
      assert.deepEqual(await readdir(join(dir, 'private', 'uploads')).catch(() => []), [])
    })
  })
})

test('checksum sha256 matches the sha256 of the stored bytes', async () => {
  await withDir(async (dir) => {
    const disk = local({ root: join(dir, 'private') })
    const content = new Uint8Array([...PNG, ...new Uint8Array(300_000).map((_, index) => index % 251)])
    await withApp(disk, { checksum: 'sha256' }, async (post) => {
      const answer = await post(multipart('f', 'big.png', content))
      assert.equal(answer.status, 200)
      const stored = answer.body.files[0]
      const expected = createHash('sha256').update(content).digest('hex')
      assert.equal(stored?.checksum, expected)
      assert.equal(createHash('sha256').update(await disk.get(stored?.path ?? '')).digest('hex'), expected)
    })
  })
})

test('without checksum the stored file has no checksum field', async () => {
  await withDir(async (dir) => {
    await withApp(local({ root: join(dir, 'private') }), {}, async (post) => {
      const answer = await post(multipart('f', 'a.png', PNG))
      assert.equal('checksum' in (answer.body.files[0] ?? {}), false)
    })
  })
})
