import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { local, normalizePath, presignUrl, s3, signRequest, sniffType, storage, storeUpload } from '../src/index.ts'
import type { Disk, StoredUpload } from '../src/index.ts'
import { EMPTY_PAYLOAD_SHA256 } from '../src/sigv4.ts'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
const PDF = new TextEncoder().encode('%PDF-1.7\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF')

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<FactoriaError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof FactoriaError, `expected FactoriaError, got ${String(error)}`)
    assert.equal(error.code, code)
    return error
  }
  assert.fail(`expected rejection with ${code}`)
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-storage-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── SigV4 against the AWS documentation vectors ─────────────────────────────────────────────────
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (GET Object, Range)
// https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html (presigned GET)
const AWS_EXAMPLE = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  service: 's3',
}
const AWS_DATE = new Date('2013-05-24T00:00:00Z')

test('SigV4: the AWS "GET Object" example signs to the documented signature', () => {
  const signed = signRequest({
    method: 'GET',
    url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
    headers: { range: 'bytes=0-9' },
    payloadHash: EMPTY_PAYLOAD_SHA256,
    date: AWS_DATE,
    credentials: AWS_EXAMPLE,
  })
  assert.equal(
    signed.canonicalRequest,
    ['GET', '/test.txt', '', 'host:examplebucket.s3.amazonaws.com', 'range:bytes=0-9', `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}`, 'x-amz-date:20130524T000000Z', '', 'host;range;x-amz-content-sha256;x-amz-date', EMPTY_PAYLOAD_SHA256].join('\n'),
  )
  assert.equal(createHash('sha256').update(signed.canonicalRequest).digest('hex'), '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972')
  assert.equal(signed.stringToSign, ['AWS4-HMAC-SHA256', '20130524T000000Z', '20130524/us-east-1/s3/aws4_request', '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972'].join('\n'))
  assert.equal(signed.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41')
  assert.equal(
    signed.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  )
})

test('SigV4: the AWS presigned GET example yields the documented signature and URL', () => {
  const presigned = presignUrl({ method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), expiresInSeconds: 86400, date: AWS_DATE, credentials: AWS_EXAMPLE })
  assert.equal(presigned.signature, 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404')
  assert.equal(
    presigned.url,
    'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
  )
})

// ── S3 disk against an in-process fake S3 ───────────────────────────────────────────────────────
interface FakeS3 {
  readonly server: Server
  readonly origin: string
  readonly objects: Map<string, { body: Buffer; contentType: string | undefined }>
  readonly requests: Array<{ method: string; url: string; authorization: string | undefined; sha: string | undefined }>
}

async function startFakeS3(): Promise<FakeS3> {
  const objects = new Map<string, { body: Buffer; contentType: string | undefined }>()
  const requests: FakeS3['requests'] = []
  const server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const authorization = request.headers.authorization
      const sha = request.headers['x-amz-content-sha256']
      requests.push({ method: request.method ?? '', url: request.url ?? '', authorization, sha: typeof sha === 'string' ? sha : undefined })
      const key = (request.url ?? '').split('?')[0] ?? ''
      // A real S3 rejects a body whose hash does not match the signed one.
      if (authorization === undefined || !authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIATEST/') || (request.method === 'PUT' && sha !== createHash('sha256').update(body).digest('hex'))) {
        response.statusCode = 403
        return void response.end('denied')
      }
      switch (request.method) {
        case 'PUT':
          objects.set(key, { body, contentType: request.headers['content-type'] })
          response.statusCode = 200
          return void response.end()
        case 'GET': {
          const found = objects.get(key)
          response.statusCode = found === undefined ? 404 : 200
          return void response.end(found?.body)
        }
        case 'HEAD':
          response.statusCode = objects.has(key) ? 200 : 404
          return void response.end()
        case 'DELETE':
          objects.delete(key)
          response.statusCode = 204
          return void response.end()
        default:
          response.statusCode = 405
          return void response.end()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { server, origin: `http://127.0.0.1:${port}`, objects, requests }
}

const stopServer = async (server: Server): Promise<void> => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

test('s3 disk: put, get, stream, exists, delete and temporaryUrl against a fake S3 server', async () => {
  const fake = await startFakeS3()
  try {
    const disk = s3({ endpoint: fake.origin, bucket: 'photos', region: 'eu-west-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true })
    await disk.put('a/b c/report.txt', 'héllo', { contentType: 'text/plain' })
    assert.deepEqual([...fake.objects.keys()], ['/photos/a/b%20c/report.txt'])
    assert.equal(fake.objects.get('/photos/a/b%20c/report.txt')?.contentType, 'text/plain')

    assert.equal(new TextDecoder().decode(await disk.get('a/b c/report.txt')), 'héllo')
    assert.equal(await new Response(await disk.stream('a/b c/report.txt')).text(), 'héllo')
    assert.equal(await disk.exists('a/b c/report.txt'), true)
    assert.equal(await disk.exists('missing.txt'), false)
    await rejectsWith(disk.get('missing.txt'), 'FCT_E105')

    await disk.delete('a/b c/report.txt')
    assert.equal(await disk.exists('a/b c/report.txt'), false)
    await disk.delete('a/b c/report.txt') // deleting twice is fine

    const signedUrl = new URL(await disk.temporaryUrl('a/b c/report.txt', 300))
    assert.equal(signedUrl.origin, fake.origin)
    assert.equal(signedUrl.pathname, '/photos/a/b%20c/report.txt')
    assert.equal(signedUrl.searchParams.get('X-Amz-Expires'), '300')
    assert.equal(signedUrl.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
    assert.match(signedUrl.searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/)
    assert.equal(disk.url('x/y.txt'), `${fake.origin}/photos/x/y.txt`)

    assert.ok(fake.requests.every((entry) => entry.authorization?.includes('/eu-west-1/s3/aws4_request') === true))
    // Wrong credentials are rejected by the server and surface as a storage failure.
    const bad = s3({ endpoint: fake.origin, bucket: 'photos', region: 'eu-west-1', accessKeyId: 'AKIAWRONG', secretAccessKey: 'x', forcePathStyle: true })
    await rejectsWith(bad.put('x.txt', 'x'), 'FCT_E107')
  } finally {
    await stopServer(fake.server)
  }
})

test('s3 disk: virtual-hosted style puts the bucket in the host', () => {
  const disk = s3({ bucket: 'my-bucket', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret' })
  assert.equal(disk.url('dir/file.png'), 'https://my-bucket.s3.us-east-1.amazonaws.com/dir/file.png')
})

test('s3 disk refuses unsafe paths before any request', async () => {
  let called = false
  const disk = s3({ endpoint: 'http://127.0.0.1:1', bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's', forcePathStyle: true, fetch: async () => { called = true; return new Response() } })
  await rejectsWith(disk.get('../secret'), 'FCT_E104')
  await rejectsWith(disk.put('/etc/passwd', 'x'), 'FCT_E104')
  assert.equal(called, false)
})

// ── path normalisation and the local disk ───────────────────────────────────────────────────────
test('normalizePath cleans harmless paths and refuses traversal, absolute paths and NUL', () => {
  assert.equal(normalizePath('a//b/./c.txt'), 'a/b/c.txt')
  assert.equal(normalizePath('a\\b\\c.txt'), 'a/b/c.txt')
  for (const bad of ['../x', 'a/../../x', 'a/..', '/etc/passwd', '\\windows\\x', 'C:\\x', 'C:/x', 'a\0b', 'a\0', '', '.', '//host/share', 'a/\n/b']) {
    assert.throws(() => normalizePath(bad), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E104', JSON.stringify(bad))
  }
})

test('local disk: put/get/stream/exists/delete/url/temporaryUrl and traversal refusal', async () => {
  await withTempDir(async (dir) => {
    const disk = local({ root: join(dir, 'private'), baseUrl: 'https://files.example/media/', signingKey: 'k' })
    assert.equal(disk.visibility, 'private')
    await disk.put('docs/a b.txt', 'one')
    await disk.put('docs/a b.txt', 'two') // overwrite
    assert.equal(new TextDecoder().decode(await disk.get('docs/a b.txt')), 'two')
    assert.equal(await new Response(await disk.stream('docs/a b.txt')).text(), 'two')
    await disk.put('docs/stream.bin', new Blob([PNG]).stream() as ReadableStream<Uint8Array>)
    assert.deepEqual(await disk.get('docs/stream.bin'), PNG)
    assert.equal(await disk.exists('docs/a b.txt'), true)
    assert.equal(await disk.exists('docs'), false)
    assert.equal(await disk.exists('nope.txt'), false)
    assert.deepEqual(await readdir(join(dir, 'private', 'docs')), ['a b.txt', 'stream.bin'], 'no temporary files are left behind')
    assert.equal(disk.url('docs/a b.txt'), 'https://files.example/media/docs/a%20b.txt')

    const link = new URL(await disk.temporaryUrl('docs/a b.txt', 60))
    const expires = Number(link.searchParams.get('expires'))
    const signature = link.searchParams.get('signature') ?? ''
    assert.equal(disk.verifyTemporaryUrl('docs/a b.txt', expires, signature), true)
    assert.equal(disk.verifyTemporaryUrl('docs/other.txt', expires, signature), false)
    assert.equal(disk.verifyTemporaryUrl('docs/a b.txt', expires + 1, signature), false)
    assert.equal(disk.verifyTemporaryUrl('docs/a b.txt', Math.floor(Date.now() / 1000) - 10, signature), false)

    await disk.delete('docs/a b.txt')
    assert.equal(await disk.exists('docs/a b.txt'), false)
    await rejectsWith(disk.get('docs/a b.txt'), 'FCT_E105')
    await rejectsWith(disk.stream('docs/a b.txt'), 'FCT_E105')

    for (const bad of ['../outside.txt', '/abs.txt', 'a\0b.txt', 'docs/../../outside.txt']) {
      await rejectsWith(disk.put(bad, 'x'), 'FCT_E104')
      await rejectsWith(disk.get(bad), 'FCT_E104')
    }
    assert.equal(await local({ root: join(dir, 'public', 'assets') }).visibility, 'public')
  })
})

test('local disk refuses to follow a symlink out of the root', async () => {
  await withTempDir(async (dir) => {
    const outside = join(dir, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'secret.txt'), 'top secret')
    const root = join(dir, 'root')
    await mkdir(root)
    await symlink(outside, join(root, 'link'))
    const disk = local({ root })
    await rejectsWith(disk.get('link/secret.txt'), 'FCT_E104')
    await rejectsWith(disk.put('link/new.txt', 'x'), 'FCT_E104')
    assert.deepEqual(await readdir(outside), ['secret.txt'])
  })
})

// ── magic bytes and safe uploads ────────────────────────────────────────────────────────────────
test('sniffType recognises png, jpeg, gif, webp and pdf from their first bytes only', () => {
  assert.equal(sniffType(PNG), 'image/png')
  assert.equal(sniffType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])), 'image/jpeg')
  assert.equal(sniffType(new TextEncoder().encode('GIF89a......')), 'image/gif')
  assert.equal(sniffType(new TextEncoder().encode('GIF87a......')), 'image/gif')
  assert.equal(sniffType(new TextEncoder().encode('RIFF\x24\0\0\0WEBPVP8 ')), 'image/webp')
  assert.equal(sniffType(PDF), 'application/pdf')
  assert.equal(sniffType(new TextEncoder().encode('<?php system($_GET["c"]); ?>')), undefined)
  assert.equal(sniffType(new TextEncoder().encode('RIFF\x24\0\0\0WAVEfmt ')), undefined)
  assert.equal(sniffType(new Uint8Array()), undefined)
})

async function uploadApp(disk: Disk, options: { maxBytes?: number; allowedTypes?: Array<'image/png' | 'application/pdf'>; allowPublicDisk?: boolean } = {}) {
  return createTestApp({
    plugins: [http(), storage({ default: 'private', disks: { private: disk } })],
    routes: (router) => {
      router.post('/upload', async (ctx) => {
        const stored: StoredUpload = await storeUpload(ctx, 'file', { disk, maxBytes: options.maxBytes ?? 10_000, allowedTypes: options.allowedTypes ?? ['image/png'], ...(options.allowPublicDisk === undefined ? {} : { allowPublicDisk: options.allowPublicDisk }) })
        return stored
      })
    },
  })
}

/** Builds a multipart request body the way a browser does, returning the content type with its boundary. */
async function multipart(name: string, bytes: Uint8Array, type: string): Promise<{ body: ArrayBuffer; contentType: string }> {
  const form = new FormData()
  form.set('file', new File([bytes as Uint8Array<ArrayBuffer>], name, { type }))
  const built = new Request('http://localhost/', { method: 'POST', body: form })
  return { body: await built.arrayBuffer(), contentType: built.headers.get('content-type') ?? '' }
}

test('uploads get server-generated names and are stored outside the public folder', async () => {
  await withTempDir(async (dir) => {
    const disk = local({ root: join(dir, 'storage', 'private') })
    await using app = await uploadApp(disk)
    const { body, contentType } = await multipart('../../My Holiday.PNG', PNG, 'image/png')
    const response = await app.http.post('/upload', { headers: { 'content-type': contentType }, body })
    response.assertStatus(200)
    const stored = response.json<StoredUpload>()
    assert.match(stored.path, /^uploads\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.png$/)
    assert.equal(stored.mimeType, 'image/png')
    assert.equal(stored.size, PNG.byteLength)
    assert.equal(stored.originalName, 'My Holiday.PNG')
    assert.ok(!stored.path.includes('Holiday'), 'the client name never reaches the path')
    assert.deepEqual(await disk.get(stored.path), PNG)
    assert.deepEqual(await readdir(join(dir, 'storage', 'private', 'uploads')), [stored.path.slice('uploads/'.length)])
    assert.equal(disk.visibility, 'private')
  })
})

test('a .php disguised as png is refused, whatever name or content type it claims', async () => {
  await withTempDir(async (dir) => {
    const disk = local({ root: join(dir, 'private') })
    await using app = await uploadApp(disk)
    const php = new TextEncoder().encode('<?php system($_GET["c"]); ?>')
    const attempts: Array<[string, Uint8Array]> = [
      ['shell.png', php], // wrong content behind an image name
      ['shell.php', PNG], // real image behind a script name
      ['shell.php.png', PNG], // double extension
      ['shell.png.php', PNG],
      ['photo.pdf', PNG], // extension that does not fit the content
      ['.htaccess', PNG],
      ['logo.svg', PNG],
    ]
    for (const [name, bytes] of attempts) {
      const { body, contentType } = await multipart(name, bytes, 'image/png')
      const response = await app.http.post('/upload', { headers: { 'content-type': contentType }, body })
      response.assertProblem(422, 'FCT_E104')
    }
    // A polyglot: valid PNG header followed by PHP is typed as PNG and stored as .png, never as .php.
    const polyglot = new Uint8Array([...PNG, ...php])
    const { body, contentType } = await multipart('x.png', polyglot, 'image/png')
    const stored = (await app.http.post('/upload', { headers: { 'content-type': contentType }, body })).json<StoredUpload>()
    assert.ok(stored.path.endsWith('.png'))
    assert.equal(await readdir(join(dir, 'private', 'uploads')).then((files) => files.length), 1, 'only the polyglot was stored')
  })
})

test('uploads enforce size, allowed types, multipart framing and the private-disk rule', async () => {
  await withTempDir(async (dir) => {
    const disk = local({ root: join(dir, 'private') })
    await using small = await uploadApp(disk, { maxBytes: PNG.byteLength - 1 })
    const big = await multipart('a.png', PNG, 'image/png')
    ;(await small.http.post('/upload', { headers: { 'content-type': big.contentType }, body: big.body })).assertProblem(422, 'FCT_E104')

    await using onlyPdf = await uploadApp(disk, { allowedTypes: ['application/pdf'] })
    ;(await onlyPdf.http.post('/upload', { headers: { 'content-type': big.contentType }, body: big.body })).assertProblem(422, 'FCT_E104')
    const pdf = await multipart('doc.pdf', PDF, 'application/pdf')
    ;(await onlyPdf.http.post('/upload', { headers: { 'content-type': pdf.contentType }, body: pdf.body })).assertStatus(200)

    await using any = await uploadApp(disk)
    ;(await any.http.post('/upload', { json: { file: 'x' } })).assertProblem(415, 'FCT_E104')
    const empty = await multipart('empty.png', new Uint8Array(), 'image/png')
    ;(await any.http.post('/upload', { headers: { 'content-type': empty.contentType }, body: empty.body })).assertProblem(422, 'FCT_E104')

    const publicDisk = local({ root: join(dir, 'public', 'uploads') })
    await using onPublic = await uploadApp(publicDisk)
    ;(await onPublic.http.post('/upload', { headers: { 'content-type': big.contentType }, body: big.body })).assertProblem(422, 'FCT_E104')
    assert.equal(await publicDisk.exists('uploads'), false)
    await using allowed = await uploadApp(publicDisk, { allowPublicDisk: true })
    ;(await allowed.http.post('/upload', { headers: { 'content-type': big.contentType }, body: big.body })).assertStatus(200)
  })
})

test('the storage plugin binds named disks', async () => {
  await withTempDir(async (dir) => {
    await using app = await createTestApp({ plugins: [storage({ default: 'a', disks: { a: local({ root: join(dir, 'a') }), b: local({ root: join(dir, 'b') }) } })] })
    const manager = app.app.container.make('storage')
    assert.deepEqual(manager.names, ['a', 'b'])
    assert.equal(manager.disk(), manager.disk('a'))
    assert.throws(() => manager.disk('missing'), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E105')
  })
})
