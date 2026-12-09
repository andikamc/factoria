import assert from 'node:assert/strict'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { createWriteStream } from '@factoria-js/support/fs'
import { mkdtemp, readdir, rm, stat, writeFile } from '@factoria-js/support/fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { after, describe, it } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { local, s3, signRequest, storage, storeUploads } from '../src/index.ts'
import type { Disk, StoredUploads, StreamingDisk } from '../src/index.ts'
import { EMPTY_PAYLOAD_SHA256, sha256Hex } from '../src/sigv4.ts'

const MIB = 1024 * 1024

// The memory tests sample live memory after a collection. CI runs `node --no-warnings --test` without
// --expose-gc, so expose it here (the documented v8 way: set the flag, then read `gc` from a fresh context).
if (globalThis.gc === undefined) {
  setFlagsFromString('--expose-gc')
  globalThis.gc = runInNewContext('gc') as NonNullable<typeof globalThis.gc>
}
// V8 frees dead ArrayBuffer backing stores on a background thread after a collection, so right after
// gc() `process.memoryUsage().arrayBuffers` can still count parts that are already garbage, and the
// sampled "live" number jumps by whole parts at random (measured: 32.6 to 66.6 MiB for a run that
// never holds more than 4 parts). Sweeping on the main thread makes gc() return only once they are
// freed, so the number below is live memory and the bound can stay tight.
setFlagsFromString('--no-concurrent-array-buffer-sweeping')
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
const PDF_HEAD = new TextEncoder().encode('%PDF-1.7\n')
const BOUNDARY = '----factoria-storage-boundary'

const dirs: string[] = []
const tempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'fct-storage-stream-'))
  dirs.push(dir)
  return dir
}
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<FactoriaError> {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(isFactoriaError(caught), `expected ${code}, got ${String(caught)}`)
  assert.equal(caught.code, code, caught.message)
  return caught
}

/** Deterministic pseudo-random bytes, generated chunk by chunk (never held whole). */
function generated(size: number, chunk = 256 * 1024, seed = 1): { stream(): ReadableStream<Uint8Array>; sha256(): string } {
  const block = (index: number): Uint8Array => {
    const length = Math.min(chunk, size - index * chunk)
    const out = new Uint8Array(length)
    let state = (seed * 2_654_435_761 + index * 40_503) >>> 0
    for (let at = 0; at < length; at++) {
      state = (state * 1_103_515_245 + 12_345) >>> 0
      out[at] = state >>> 24
    }
    return out
  }
  const blocks = Math.ceil(size / chunk)
  return {
    stream() {
      let index = 0
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index >= blocks) return controller.close()
          controller.enqueue(block(index++))
        },
      })
    },
    sha256() {
      const hash = createHash('sha256')
      for (let index = 0; index < blocks; index++) hash.update(block(index))
      return hash.digest('hex')
    },
  }
}

// ── SigV4 per part: documented AWS vectors plus a pinned UploadPart vector ─────────────────────
const AWS_EXAMPLE = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', service: 's3' }
const AWS_DATE = new Date('2013-05-24T00:00:00Z')
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest()

describe('SigV4 for multipart parts', () => {
  it('signs a body by its SHA-256: the AWS "PUT Object" example', () => {
    const body = 'Welcome to Amazon S3.'
    assert.equal(sha256Hex(body), '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072')
    const signed = signRequest({
      method: 'PUT',
      url: new URL('https://examplebucket.s3.amazonaws.com/test$file.text'),
      headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
      payloadHash: sha256Hex(body),
      date: AWS_DATE,
      credentials: AWS_EXAMPLE,
    })
    assert.equal(signed.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd')
  })

  it('canonicalises the query string: the AWS "GET Bucket (List Objects)" example', () => {
    const signed = signRequest({ method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'), payloadHash: EMPTY_PAYLOAD_SHA256, date: AWS_DATE, credentials: AWS_EXAMPLE })
    assert.equal(signed.signature, '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
  })

  it('signs an UploadPart (fixed vector), each part over its own hash', () => {
    const part = new Uint8Array(5 * MIB).fill(0x61)
    const payloadHash = sha256Hex(part)
    const url = new URL('https://examplebucket.s3.amazonaws.com/big/object.bin?partNumber=2&uploadId=VXBsb2FkIElEIGZvciA2aWWpbmcncyBteS1tb3ZpZS5tMnRzIHVwbG9hZA')
    const signed = signRequest({ method: 'PUT', url, payloadHash, date: AWS_DATE, credentials: AWS_EXAMPLE })
    const canonical = [
      'PUT',
      '/big/object.bin',
      'partNumber=2&uploadId=VXBsb2FkIElEIGZvciA2aWWpbmcncyBteS1tb3ZpZS5tMnRzIHVwbG9hZA',
      'host:examplebucket.s3.amazonaws.com',
      `x-amz-content-sha256:${payloadHash}`,
      'x-amz-date:20130524T000000Z',
      '',
      'host;x-amz-content-sha256;x-amz-date',
      payloadHash,
    ].join('\n')
    assert.equal(signed.canonicalRequest, canonical)
    // Independent re-derivation of the signature from the canonical request (the SigV4 HMAC chain).
    const key = hmac(hmac(hmac(hmac(`AWS4${AWS_EXAMPLE.secretAccessKey}`, '20130524'), 'us-east-1'), 's3'), 'aws4_request')
    const stringToSign = ['AWS4-HMAC-SHA256', '20130524T000000Z', '20130524/us-east-1/s3/aws4_request', createHash('sha256').update(canonical).digest('hex')].join('\n')
    assert.equal(signed.signature, createHmac('sha256', key).update(stringToSign).digest('hex'))
    // Pinned: a change to canonicalisation or signing shows up here byte for byte.
    assert.equal(payloadHash, 'a29968fad2e782aa9f2040a35f05adb97ed8979eb1f572c8c8ea78637e275f3c')
    assert.equal(signed.signature, 'f336abb6802a7f1cbd334d33bbf2c467689a72904dd0e2c8d2e97a6473b40fe6')
  })
})

// ── a fake S3 that speaks the multipart API and verifies every signed hash ───────────────────────
interface FakeMultipart {
  server: Server
  origin: string
  readonly objects: Map<string, Buffer>
  readonly uploads: Map<string, { key: string; parts: Map<number, Buffer> }>
  readonly calls: string[]
  peakParallelParts: number
  /** Fail the n-th UploadPart (1-based) with this status. */
  failPart?: { readonly number: number; readonly status: number }
}

async function startFakeMultipartS3(): Promise<FakeMultipart> {
  const objects = new Map<string, Buffer>()
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()
  const calls: string[] = []
  let parallel = 0
  const fake: FakeMultipart = { server: undefined as unknown as Server, origin: '', objects, uploads, calls, peakParallelParts: 0 }
  fake.server = createServer((request: IncomingMessage, response) => {
    const url = new URL(request.url ?? '/', 'http://fake')
    const isPart = request.method === 'PUT' && url.searchParams.has('uploadId')
    if (isPart) fake.peakParallelParts = Math.max(fake.peakParallelParts, ++parallel)
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      if (isPart) parallel--
      const body = Buffer.concat(chunks)
      const key = url.pathname
      const signedHash = request.headers['x-amz-content-sha256']
      if (!String(request.headers.authorization).startsWith('AWS4-HMAC-SHA256 ') || signedHash !== createHash('sha256').update(body).digest('hex')) {
        response.statusCode = 403
        return void response.end('<Error><Code>SignatureDoesNotMatch</Code></Error>')
      }
      const uploadId = url.searchParams.get('uploadId')
      if (request.method === 'POST' && url.searchParams.has('uploads')) {
        const id = randomUUID()
        uploads.set(id, { key, parts: new Map() })
        calls.push('create')
        return void response.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
      }
      if (request.method === 'PUT' && uploadId !== null) {
        const upload = uploads.get(uploadId)
        const number = Number(url.searchParams.get('partNumber'))
        calls.push(`part ${number} ${body.length}`)
        if (upload === undefined) return void ((response.statusCode = 404), response.end())
        if (fake.failPart?.number === number) {
          response.statusCode = fake.failPart.status
          return void response.end('<Error><Code>InternalError</Code></Error>')
        }
        upload.parts.set(number, body)
        response.setHeader('etag', `"${createHash('md5').update(body).digest('hex')}"`)
        return void response.end()
      }
      if (request.method === 'POST' && uploadId !== null) {
        const upload = uploads.get(uploadId)
        calls.push('complete')
        if (upload === undefined) return void ((response.statusCode = 404), response.end())
        const numbers = [...body.toString('utf8').matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) => Number(match[1]))
        const sizes = numbers.map((number) => upload.parts.get(number)?.length ?? -1)
        // S3 rule: every part but the last is at least 5 MiB.
        if (sizes.slice(0, -1).some((size) => size < 5 * MIB) || sizes.includes(-1)) {
          response.statusCode = 400
          return void response.end('<Error><Code>EntityTooSmall</Code></Error>')
        }
        objects.set(key, Buffer.concat(numbers.map((number) => upload.parts.get(number) as Buffer)))
        uploads.delete(uploadId)
        return void response.end('<CompleteMultipartUploadResult><ETag>"x-2"</ETag></CompleteMultipartUploadResult>')
      }
      if (request.method === 'DELETE' && uploadId !== null) {
        calls.push('abort')
        uploads.delete(uploadId)
        response.statusCode = 204
        return void response.end()
      }
      if (request.method === 'PUT') {
        calls.push(`put ${body.length}`)
        objects.set(key, body)
        return void response.end()
      }
      if (request.method === 'GET') {
        const found = objects.get(key)
        response.statusCode = found === undefined ? 404 : 200
        return void response.end(found)
      }
      response.statusCode = 405
      response.end()
    })
  })
  await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve))
  fake.origin = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
  return fake
}

/** `promise`'s outcome, or `'hung'` when it has not settled within `ms`. */
const within = async <T,>(promise: Promise<T>, ms: number): Promise<T | 'hung'> => Promise.race([promise, sleep(ms).then(() => 'hung' as const)])

const stopServer = async (server: Server): Promise<void> => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

const diskOn = (fake: FakeMultipart, extra: Partial<Parameters<typeof s3>[0]> = {}): StreamingDisk =>
  s3({ endpoint: fake.origin, bucket: 'b', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true, ...extra })

describe('s3 multipart put (fake S3)', () => {
  it('a small known-size body is still one PUT; a small stream too', async () => {
    const fake = await startFakeMultipartS3()
    try {
      const disk = diskOn(fake)
      await disk.put('small.txt', 'hello')
      await disk.put('small-stream.bin', new Blob([PNG]).stream() as ReadableStream<Uint8Array>)
      assert.deepEqual(fake.calls, ['put 5', `put ${PNG.byteLength}`])
      assert.deepEqual(fake.objects.get('/b/small-stream.bin'), Buffer.from(PNG))
    } finally {
      await stopServer(fake.server)
    }
  })

  it('a 40 MiB stream goes in 5 MiB parts, at most `concurrency` at once, byte-identical', async () => {
    const fake = await startFakeMultipartS3()
    try {
      const size = 40 * MIB + 12_345
      const source = generated(size, 300_001)
      await diskOn(fake, { partSize: 5 * MIB, concurrency: 3 }).put('big/stream.bin', source.stream(), { contentType: 'application/octet-stream' })
      // Parts finish in any order: compare by part number. Every part but the last is exactly partSize.
      const parts = fake.calls.filter((call) => call.startsWith('part')).toSorted((a, b) => Number(a.split(' ')[1]) - Number(b.split(' ')[1]))
      assert.deepEqual(parts, [...Array.from({ length: 8 }, (_, index) => `part ${index + 1} ${5 * MIB}`), `part 9 ${12_345}`])
      assert.ok(fake.peakParallelParts <= 3, `peak ${fake.peakParallelParts} parallel parts`)
      assert.ok(fake.peakParallelParts >= 2, 'parts were uploaded concurrently')
      assert.equal(createHash('sha256').update(fake.objects.get('/b/big/stream.bin') ?? Buffer.alloc(0)).digest('hex'), source.sha256())
      assert.equal(fake.uploads.size, 0)
    } finally {
      await stopServer(fake.server)
    }
  })

  it('a large known-size body uses multipart; an empty stream is one empty PUT', async () => {
    const fake = await startFakeMultipartS3()
    try {
      const disk = diskOn(fake, { partSize: 5 * MIB })
      await disk.put('bytes.bin', new Uint8Array(11 * MIB).fill(7))
      assert.equal(fake.calls[0], 'create')
      assert.equal(fake.calls.at(-1), 'complete')
      assert.deepEqual(fake.calls.slice(1, -1).toSorted(), [`part 1 ${5 * MIB}`, `part 2 ${5 * MIB}`, `part 3 ${MIB}`])
      assert.equal(fake.objects.get('/b/bytes.bin')?.length, 11 * MIB)
      fake.calls.length = 0
      await disk.put('empty.bin', new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }))
      assert.deepEqual(fake.calls, ['put 0'])
    } finally {
      await stopServer(fake.server)
    }
  })

  it('a failing part aborts the upload and throws FCT_E125; no object, no upload left', async () => {
    const fake = await startFakeMultipartS3()
    try {
      fake.failPart = { number: 3, status: 500 }
      // 12 parts, so "stopped early" is not met by running out of parts.
      const error = await rejectsWith(diskOn(fake, { partSize: 5 * MIB, concurrency: 2 }).put('broken.bin', generated(60 * MIB).stream()), 'FCT_E125')
      assert.equal(error.status, 502)
      assert.equal(error.meta.aborted, true)
      assert.ok(fake.calls.includes('abort'))
      assert.equal(fake.objects.has('/b/broken.bin'), false)
      assert.equal(fake.uploads.size, 0)
      // Counted from the failing part's answer, not from the start: how late that part reaches the server depends
      // on the machine, and the other slot keeps sending until then. After it, only the part already in flight in
      // the other slot, and one more started before the failure was seen, may still arrive.
      const parts = fake.calls.filter((call) => call.startsWith('part'))
      const failedAt = parts.findIndex((call) => call.startsWith('part 3 '))
      assert.notEqual(failedAt, -1, `the failing part reached the server (parts in arrival order: ${parts.join(', ')})`)
      assert.ok(parts.length - 1 - failedAt <= 2, `stopped reading the source soon after the failure (parts in arrival order: ${parts.join(', ')})`)
    } finally {
      await stopServer(fake.server)
    }
  })

  it('a source stream that errors mid-way aborts the upload (FCT_E125, cause kept)', async () => {
    const fake = await startFakeMultipartS3()
    try {
      let sent = 0
      const failing = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 12 * MIB) return controller.error(new Error('the export query died'))
          controller.enqueue(new Uint8Array(MIB))
          sent += MIB
        },
      })
      const error = await rejectsWith(diskOn(fake, { partSize: 5 * MIB }).put('half.bin', failing), 'FCT_E125')
      assert.match(error.message, /the export query died/)
      assert.ok(fake.calls.includes('abort'))
      assert.equal(fake.uploads.size, 0)
      assert.equal(fake.objects.size, 0)
    } finally {
      await stopServer(fake.server)
    }
  })

  it('putFile streams a local file (multipart when large) on S3, and works on the local disk', async () => {
    const fake = await startFakeMultipartS3()
    const dir = await tempDir()
    try {
      const file = join(dir, 'export.bin')
      const source = generated(12 * MIB + 3)
      await pipeline(source.stream(), createWriteStream(file))
      await diskOn(fake, { partSize: 5 * MIB }).putFile('exports/export.bin', file)
      assert.equal(fake.calls.filter((call) => call.startsWith('part')).length, 3)
      assert.equal(createHash('sha256').update(fake.objects.get('/b/exports/export.bin') ?? Buffer.alloc(0)).digest('hex'), source.sha256())

      const small = join(dir, 'small.txt')
      await writeFile(small, 'tiny')
      fake.calls.length = 0
      await diskOn(fake).putFile('small.txt', small)
      assert.deepEqual(fake.calls, ['put 4'])

      const disk = local({ root: join(dir, 'disk') })
      await disk.putFile('copies/export.bin', file)
      assert.equal(createHash('sha256').update(await disk.get('copies/export.bin')).digest('hex'), source.sha256())
      await rejectsWith(disk.putFile('x.bin', dir), 'FCT_E105')
      await assert.rejects(disk.putFile('y.bin', join(dir, 'missing')), /ENOENT/)
      await rejectsWith(disk.putFile('../escape.bin', file), 'FCT_E104')
      assert.deepEqual(await readdir(join(dir, 'disk', 'copies')), ['export.bin'], 'no temporary files left')
    } finally {
      await stopServer(fake.server)
    }
  })

  it('regression: a request on a kept-alive socket the server already closed is retried once on a fresh one', async () => {
    // A raw TCP server that answers one request per connection with keep-alive, then closes the socket a
    // moment later, as a server does when its idle timeout fires. A request the client sends on that
    // socket in between is never processed: the client sees ECONNRESET with no answer.
    const requests: string[] = []
    const server = createNetServer((socket) => {
      let buffered = ''
      let answered = false
      socket.on('error', () => undefined)
      socket.on('data', (chunk) => {
        if (answered) return // arrived after the "idle" close was decided: dropped, as by a real server
        buffered += chunk.toString('latin1')
        const end = buffered.indexOf('\r\n\r\n')
        if (end < 0) return
        const length = Number(/content-length: *(\d+)/i.exec(buffered.slice(0, end))?.[1] ?? 0)
        if (buffered.length < end + 4 + length) return
        answered = true
        requests.push(buffered.slice(0, buffered.indexOf(' ', buffered.indexOf(' ') + 1)))
        socket.write('HTTP/1.1 200 OK\r\netag: "e"\r\ncontent-length: 0\r\nkeep-alive: timeout=60\r\n\r\n')
        setTimeout(() => socket.resetAndDestroy(), 25)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const disk = s3({ endpoint: origin, bucket: 'b', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true })
      const failures: string[] = []
      for (let i = 0; i < 20; i++) {
        await disk.put(`f${i}.txt`, 'x').catch((error: unknown) => void failures.push(errorChain(error)))
        // The next request goes out on the pooled socket just before the server resets it.
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      assert.deepEqual(failures, [], 'no request fails because of a stale pooled socket')
      assert.equal(requests.length, 20, `every request reached the server exactly once: ${requests.length}`)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('regression: a silent endpoint times out; a stalled part aborts the multipart upload (FCT_E125)', async () => {
    // A server that accepts connections and requests, then never answers the chosen requests.
    const calls: string[] = []
    const silent = createServer((request: IncomingMessage, response) => {
      const url = new URL(request.url ?? '/', 'http://fake')
      request.resume()
      request.on('end', () => {
        if (url.searchParams.has('uploads')) {
          calls.push('create')
          return void response.end('<InitiateMultipartUploadResult><UploadId>u-stall</UploadId></InitiateMultipartUploadResult>')
        }
        if (request.method === 'DELETE') {
          calls.push('abort')
          response.statusCode = 204
          return void response.end()
        }
        if (url.searchParams.get('partNumber') === '2') {
          calls.push('part 2 stalls')
          return // never answered
        }
        if (url.searchParams.has('partNumber')) {
          calls.push(`part ${url.searchParams.get('partNumber')}`)
          response.setHeader('etag', '"e"')
          return void response.end()
        }
        calls.push(`${request.method} stalls`)
        // A plain PUT or GET: never answered either.
      })
    })
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`
    try {
      const disk = s3({ endpoint: origin, bucket: 'b', region: 'us-east-1', accessKeyId: 'AKIATEST', secretAccessKey: 'secret', forcePathStyle: true, partSize: 5 * MIB, concurrency: 1, timeoutMs: 300 })
      let started = Date.now()
      const single = await within(disk.put('small.txt', 'hello').then(() => 'resolved', (error: unknown) => error), 5_000)
      assert.notEqual(single, 'hung', 'a silent single PUT must time out')
      assert.ok(isFactoriaError(single) && single.code === 'FCT_E107', `single PUT: ${String(single)}`)
      assert.ok(Date.now() - started < 2_000, `timed out after ${Date.now() - started} ms`)

      started = Date.now()
      const multipart = await within(disk.put('big.bin', generated(12 * MIB).stream()).then(() => 'resolved', (error: unknown) => error), 8_000)
      assert.notEqual(multipart, 'hung', 'a stalled part must time out')
      assert.ok(isFactoriaError(multipart) && multipart.code === 'FCT_E125', `multipart: ${String(multipart)}`)
      assert.equal(multipart.meta.aborted, true)
      assert.ok(calls.includes('part 2 stalls') && calls.includes('abort'), `calls: ${calls.join(', ')}`)
      assert.ok(Date.now() - started < 4_000, `aborted after ${Date.now() - started} ms`)
    } finally {
      silent.closeAllConnections()
      await new Promise<void>((resolve) => silent.close(() => resolve()))
    }
  })

  it('rejects part sizes below the S3 minimum', () => {
    assert.throws(() => s3({ bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's', partSize: 1024 }), RangeError)
    assert.throws(() => s3({ bucket: 'b', region: 'r', accessKeyId: 'k', secretAccessKey: 's', concurrency: 0 }), RangeError)
  })

  it('memory stays within partSize × (concurrency + 1) for a 256 MiB stream (needs --expose-gc)', async () => {
    const fake = await startFakeMultipartS3()
    try {
      // The fake keeps every part, so measure only this process's upload buffers via a sink server.
      fake.server.removeAllListeners('request')
      fake.server.on('request', (request: IncomingMessage, response) => {
        const url = new URL(request.url ?? '/', 'http://fake')
        request.resume()
        request.on('end', () => {
          if (url.searchParams.has('uploads')) return void response.end('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>')
          if (request.method === 'PUT') {
            response.setHeader('etag', '"e"')
            return void response.end()
          }
          response.end('<CompleteMultipartUploadResult/>')
        })
      })
      // Live memory: collect before each sample, so garbage waiting for the GC is not counted.
      const gc = globalThis.gc
      if (gc === undefined) return
      gc()
      const base = process.memoryUsage()
      let peakHeap = base.heapUsed
      let peakBuffers = base.arrayBuffers
      const sampler = setInterval(() => {
        gc()
        const now = process.memoryUsage()
        peakHeap = Math.max(peakHeap, now.heapUsed)
        peakBuffers = Math.max(peakBuffers, now.arrayBuffers)
      }, 2)
      try {
        // Not `fetch`-overridden: the default node:http transport is what this measures.
        await diskOn(fake, { partSize: 8 * MIB, concurrency: 4 }).put('huge.bin', generated(256 * MIB).stream())
      } finally {
        clearInterval(sampler)
      }
      const heap = (peakHeap - base.heapUsed) / MIB
      const buffers = (peakBuffers - base.arrayBuffers) / MIB
      console.log(`s3 multipart: 256 MiB stream, 8 MiB parts × 4: live array buffers +${buffers.toFixed(1)} MiB, heap +${heap.toFixed(1)} MiB`)
      assert.ok(buffers <= 8 * (4 + 1) + 4, `live array buffers grew ${buffers.toFixed(1)} MiB, above partSize × (concurrency + 1)`)
      assert.ok(heap < 16, `heap grew ${heap.toFixed(1)} MiB`)
    } finally {
      await stopServer(fake.server)
    }
  })
})

// ── storeUploads ───────────────────────────────────────────────────────────────────────────────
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

/** The last error a test upload route threw: a 5xx body hides the message, this keeps it for assertions. */
let lastUploadError: unknown

async function uploadsApp(disk: Disk, options: Partial<Parameters<typeof storeUploads>[1]> = {}) {
  return createTestApp({
    plugins: [http(), storage({ default: 'private', disks: { private: disk } })],
    routes: (router) => {
      router.post('/uploads', { bodyLimit: 64 * MIB }, async (ctx) => {
        try {
          const stored: StoredUploads = await storeUploads(ctx, { disk, maxBytes: 4 * MIB, allowedTypes: ['image/png', 'application/pdf'], maxFiles: 3, ...options })
          return stored
        } catch (error) {
          lastUploadError = error
          throw error
        }
      })
    },
  })
}

/** `message <- cause message <- …` of an error, for assertion messages. */
function errorChain(error: unknown): string {
  const parts: string[] = []
  for (let current = error, depth = 0; current !== undefined && depth < 5; depth++) {
    parts.push(current instanceof Error ? `${(current as { code?: string }).code ?? current.name}: ${current.message}` : String(current))
    current = (current as { cause?: unknown } | null)?.cause
  }
  return parts.join(' <- ')
}

const post = (app: Awaited<ReturnType<typeof uploadsApp>>, body: Uint8Array) =>
  app.http.post('/uploads', { headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: body as Uint8Array<ArrayBuffer> })

describe('storeUploads', () => {
  it('streams files to the disk under generated names, with the sniffed type and the form fields', async () => {
    const dir = await tempDir()
    const disk = local({ root: join(dir, 'private') })
    await using app = await uploadsApp(disk)
    const pdf = new Uint8Array([...PDF_HEAD, ...new Uint8Array(200_000).fill(0x20)])
    const response = await post(app, multipartBody([
      { name: 'title', bytes: 'Quarterly' },
      { name: 'a', filename: '../../photo.png', bytes: PNG, type: 'application/x-evil' },
      { name: 'b', filename: 'report.pdf', bytes: pdf },
      { name: 'tags', bytes: 'x' },
      { name: 'tags', bytes: 'y' },
      { name: '__proto__', bytes: 'polluted?' },
    ]))
    response.assertStatus(200)
    const stored = response.json<StoredUploads>()
    assert.deepEqual(stored.fields, { title: 'Quarterly', tags: ['x', 'y'] })
    assert.equal(stored.files.length, 2)
    const [png, doc] = stored.files
    assert.match(png?.path ?? '', /^uploads\/[0-9a-f-]{36}\.png$/)
    assert.equal(png?.mimeType, 'image/png')
    assert.equal(png?.originalName, 'photo.png')
    assert.equal(png?.field, 'a')
    assert.equal(doc?.size, pdf.byteLength)
    assert.deepEqual(await disk.get(png?.path ?? ''), PNG)
    assert.deepEqual(await disk.get(doc?.path ?? ''), pdf)
    assert.deepEqual((await readdir(join(dir, 'private', 'uploads'))).length, 2, 'no temporary files')
  })

  it('refuses disguised, oversized, empty and unexpected files, deleting everything it stored', async () => {
    const dir = await tempDir()
    const disk = local({ root: join(dir, 'private') })
    const listing = async (): Promise<string[]> => readdir(join(dir, 'private', 'uploads')).catch(() => [])
    await using app = await uploadsApp(disk, { maxBytes: 1 * MIB })
    const good = { name: 'first', filename: 'ok.png', bytes: PNG }
    const php = new TextEncoder().encode('<?php system($_GET["c"]); ?>')
    const big = new Uint8Array([...PNG, ...new Uint8Array(2 * MIB)])
    const cases: Array<[string, Array<{ name: string; filename?: string; bytes: Uint8Array | string }>, number, string]> = [
      ['php behind a png name', [good, { name: 'x', filename: 'shell.png', bytes: php }], 422, 'FCT_E104'],
      ['png behind a php name', [good, { name: 'x', filename: 'shell.php', bytes: PNG }], 422, 'FCT_E104'],
      ['extension mismatch', [good, { name: 'x', filename: 'photo.pdf', bytes: PNG }], 422, 'FCT_E104'],
      ['oversized (cut off while streaming)', [good, { name: 'x', filename: 'big.png', bytes: big }], 413, 'FCT_E043'],
      ['empty', [good, { name: 'x', filename: 'e.png', bytes: new Uint8Array() }], 422, 'FCT_E104'],
      ['too many files', [good, good, good, good], 400, 'FCT_E124'],
      ['no file at all', [{ name: 'title', bytes: 'only a field' }], 422, 'FCT_E104'],
    ]
    for (const [label, parts, status, code] of cases) {
      const response = await post(app, multipartBody(parts))
      assert.equal(response.status, status, `${label}: ${response.text}`)
      assert.equal(response.json<{ code: string }>().code, code, label)
      assert.deepEqual(await listing(), [], `${label}: nothing left on disk`)
    }

    await using restricted = await uploadsApp(disk, { fields: ['avatar'] })
    const wrongField = await post(restricted, multipartBody([{ name: 'other', filename: 'a.png', bytes: PNG }]))
    wrongField.assertProblem(422, 'FCT_E104')

    const truncated = multipartBody([good, { name: 'x', filename: 'b.png', bytes: big }]).subarray(0, 600_000)
    const cut = await post(app, truncated)
    cut.assertProblem(400, 'FCT_E124')
    assert.deepEqual(await listing(), [], 'a body cut off mid-file leaves nothing behind')

    const publicDisk = local({ root: join(dir, 'public', 'files') })
    await using onPublic = await uploadsApp(publicDisk)
    ;(await post(onPublic, multipartBody([good]))).assertProblem(422, 'FCT_E104')
  })

  it('streams to an S3 disk as a multipart upload, and aborts it when the file is refused late', async () => {
    const fake = await startFakeMultipartS3()
    try {
      const disk = diskOn(fake, { partSize: 5 * MIB })
      await using app = await uploadsApp(disk, { maxBytes: 20 * MIB })
      const body = new Uint8Array([...PNG, ...new Uint8Array(11 * MIB).fill(9)])
      const response = await post(app, multipartBody([{ name: 'f', filename: 'large.png', bytes: body }]))
      response.assertStatus(200)
      const path = response.json<StoredUploads>().files[0]?.path ?? ''
      assert.deepEqual(fake.objects.get(`/b/${path}`), Buffer.from(body))
      assert.equal(fake.calls.filter((call) => call.startsWith('part')).length, 3)

      // Refused while the first two parts are still being read: no upload was ever created.
      fake.calls.length = 0
      await using tight = await uploadsApp(disk, { maxBytes: 7 * MIB })
      ;(await post(tight, multipartBody([{ name: 'f', filename: 'large.png', bytes: body }]))).assertProblem(413, 'FCT_E043')
      assert.deepEqual(fake.calls, [], 'nothing was sent')

      // Cut off after parts were already uploaded: the multipart upload is aborted. The body arrives in
      // small chunks, so the first parts leave before the limit is crossed (in-process, one 17 MiB chunk
      // would cross it while the first two parts are still being read).
      fake.calls.length = 0
      const larger = multipartBody([{ name: 'f', filename: 'larger.png', bytes: new Uint8Array([...PNG, ...new Uint8Array(30 * MIB).fill(5)]) }])
      let offset = 0
      const trickle = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= larger.byteLength) return controller.close()
          controller.enqueue(larger.slice(offset, offset + 256 * 1024))
          offset += 256 * 1024
        },
      })
      await using late = await uploadsApp(disk, { maxBytes: 22 * MIB })
      // A streamed body needs `duplex: 'half'`, which the test client does not set, so use the kernel directly.
      const kernel = await late.kernel()
      const refused = await kernel.fetch(new Request('http://localhost/uploads', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` }, body: trickle, duplex: 'half' } as RequestInit))
      // Read the body first: when this fails on a CI runner the problem details say which step failed.
      const problem = (await refused.json()) as { code: string; detail?: string }
      assert.equal(refused.status, 413, `expected 413 FCT_E043, got ${refused.status} ${JSON.stringify(problem)}; S3 calls: ${fake.calls.join(', ')}; error: ${errorChain(lastUploadError)}`)
      assert.equal(problem.code, 'FCT_E043')
      // A fresh binding: the deepEqual above narrowed `fake.calls` to never[].
      const calls: readonly string[] = fake.calls
      assert.equal(calls[0], 'create', `calls: ${calls.join(', ')}`)
      assert.ok(calls.some((call) => call.startsWith('part')), 'parts were sent before the cut-off')
      assert.ok(calls.includes('abort'), `calls: ${calls.join(', ')}`)
      assert.ok(!calls.includes('complete'))
      assert.equal(fake.uploads.size, 0)
      assert.equal([...fake.objects.keys()].filter((key) => key.includes('larger')).length, 0)
    } finally {
      await stopServer(fake.server)
    }
  })
})

// ── end to end over a real socket ─────────────────────────────────────────────────────────────
describe('end to end: a 100 MB multipart upload over HTTP', () => {
  it('streams to the local disk with heap growth far below the file size', async () => {
    const dir = await tempDir()
    const disk = local({ root: join(dir, 'private') })
    await using app = await createTestApp({
      plugins: [http(), storage({ default: 'private', disks: { private: disk } })],
      routes: (router) => {
        router.post('/big', { bodyLimit: 128 * MIB }, async (ctx) => storeUploads(ctx, { disk, maxBytes: 110 * MIB, allowedTypes: ['application/pdf'] }))
      },
    })
    const kernel = await app.kernel()
    const server = createServer((req, res) => void kernel.handleNode(req, res))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const size = 100 * MIB
      const content = generated(size - PDF_HEAD.byteLength, 128 * 1024, 7)
      const expected = createHash('sha256').update(PDF_HEAD)
      const head = new TextEncoder().encode(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="export.pdf"\r\nContent-Type: application/pdf\r\n\r\n`)
      const tail = new TextEncoder().encode(`\r\n--${BOUNDARY}--\r\n`)

      globalThis.gc?.()
      const base = process.memoryUsage().heapUsed
      let peak = base
      const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 5)
      const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/big', headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, 'transfer-encoding': 'chunked' } }, (response) => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        request.on('error', reject)
        void (async () => {
          const write = (bytes: Uint8Array): Promise<void> => new Promise((done) => (request.write(bytes) ? done() : request.once('drain', done)))
          await write(head)
          await write(PDF_HEAD)
          const reader = content.stream().getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            expected.update(value)
            await write(value)
          }
          await write(tail)
          request.end()
        })().catch(reject)
      })
      clearInterval(sampler)
      assert.equal(answer.status, 200, answer.body)
      const stored = JSON.parse(answer.body) as StoredUploads
      const file = stored.files[0]
      assert.equal(file?.size, size)
      assert.equal(file?.mimeType, 'application/pdf')
      assert.equal((await stat(join(dir, 'private', file?.path ?? ''))).size, size)
      const hash = createHash('sha256')
      for await (const chunk of await disk.stream(file?.path ?? '')) hash.update(chunk)
      assert.equal(hash.digest('hex'), expected.digest('hex'), 'byte-identical on disk')
      const growth = (peak - base) / MIB
      console.log(`end to end: 100 MiB multipart upload to the local disk, server+client heap growth ${growth.toFixed(1)} MiB`)
      assert.ok(growth < 48, `heap grew ${growth.toFixed(1)} MiB for a 100 MiB upload`)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
