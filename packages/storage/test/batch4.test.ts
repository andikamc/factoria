import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { azure, local, s3 } from '../src/index.ts'
import type { AzureDiskOptions } from '../src/azure.ts'

interface Recorded {
  readonly method: string
  readonly url: URL
  readonly headers: import('node:http').IncomingHttpHeaders
  readonly body: Buffer
}

/** Records each request and answers it with `respond`; `respond` may hold the response open. */
async function fakeAzure(respond: (request: Recorded, response: import('node:http').ServerResponse) => void): Promise<{ readonly requests: Recorded[]; readonly endpoint: string; close(): Promise<void> }> {
  const requests: Recorded[] = []
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
    incoming.on('end', () => {
      const record: Recorded = {
        method: incoming.method ?? 'GET',
        url: new URL(incoming.url ?? '/', `http://${incoming.headers.host}`),
        headers: incoming.headers,
        body: Buffer.concat(chunks),
      }
      requests.push(record)
      respond(record, outgoing)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  return {
    requests,
    endpoint: `http://127.0.0.1:${address.port}`,
    close: async () => await new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error)))),
  }
}

function reply(response: import('node:http').ServerResponse, status: number, body = '', headers: Record<string, string> = {}): void {
  response.writeHead(status, headers)
  response.end(body)
}

function azureOptions(endpoint: string, extra: Partial<AzureDiskOptions> = {}): AzureDiskOptions {
  return { endpoint, container: 'test-container', sas: '?sv=1&sig=batch4-secret', retries: 0, ...extra }
}

describe('azure list and delete honour the signal', () => {
  it('rejects a list that is already aborted without sending any request', async () => {
    const fake = await fakeAzure((_request, response) => reply(response, 200, '<EnumerationResults></EnumerationResults>'))
    try {
      const disk = azure(azureOptions(fake.endpoint))
      const controller = new AbortController()
      controller.abort()
      let caught: unknown
      try {
        for await (const entry of disk.list('', { signal: controller.signal })) assert.fail(`unexpected entry ${entry.path}`)
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal(caught.code, 'FCT_E125')
      assert.equal(caught.meta.reason, 'aborted')
      assert.equal(fake.requests.length, 0)
    } finally {
      await fake.close()
    }
  })

  it('stops a paged blob listing when aborted mid-listing, sending no further page', async () => {
    const controller = new AbortController()
    const fake = await fakeAzure((request, response) => {
      const marker = request.url.searchParams.get('marker')
      const page = marker === null
        ? '<EnumerationResults><Blobs><Blob><Name>a.txt</Name></Blob></Blobs><NextMarker>page2</NextMarker></EnumerationResults>'
        : '<EnumerationResults><Blobs><Blob><Name>b.txt</Name></Blob></Blobs><NextMarker></NextMarker></EnumerationResults>'
      reply(response, 200, page)
    })
    try {
      const disk = azure(azureOptions(fake.endpoint))
      const seen: string[] = []
      let caught: unknown
      try {
        for await (const entry of disk.list('', { signal: controller.signal })) {
          seen.push(entry.path)
          controller.abort()
        }
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal(caught.code, 'FCT_E125')
      assert.deepEqual(seen, ['a.txt'])
      assert.equal(fake.requests.length, 1)
    } finally {
      await fake.close()
    }
  })

  it('delete passes the signal: an aborted delete rejects with FCT_E125 and sends no request', async () => {
    const fake = await fakeAzure((_request, response) => reply(response, 202))
    try {
      const disk = azure(azureOptions(fake.endpoint))
      const controller = new AbortController()
      controller.abort()
      let caught: unknown
      try {
        await disk.delete('gone.txt', { signal: controller.signal })
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal(caught.code, 'FCT_E125')
      assert.equal(fake.requests.length, 0)
    } finally {
      await fake.close()
    }
  })

  it('a delete without a signal still succeeds', async () => {
    const fake = await fakeAzure((_request, response) => reply(response, 202))
    try {
      await azure(azureOptions(fake.endpoint)).delete('gone.txt')
      assert.equal(fake.requests[0]?.method, 'DELETE')
    } finally {
      await fake.close()
    }
  })
})

describe('azure putFile', () => {
  it('uploads a small file in exactly one Put Blob, without comp=block', async () => {
    const fake = await fakeAzure((_request, response) => reply(response, 201))
    const folder = await mkdtemp(join(tmpdir(), 'batch4-small-'))
    const file = join(folder, 'small.bin')
    await writeFile(file, Buffer.alloc(10, 66))
    try {
      await azure(azureOptions(fake.endpoint, { blockSize: 64 })).putFile('small.bin', file)
      assert.equal(fake.requests.length, 1)
      assert.equal(fake.requests[0]?.method, 'PUT')
      assert.equal(fake.requests[0]?.url.searchParams.has('comp'), false)
      assert.deepEqual(fake.requests[0]?.body, Buffer.alloc(10, 66))
    } finally {
      await rm(folder, { recursive: true, force: true })
      await fake.close()
    }
  })

  it('stops streaming a large file when aborted, and does not commit the block list', async () => {
    const controller = new AbortController()
    let blocks = 0
    const fake = await fakeAzure((request, response) => {
      if (request.url.searchParams.get('comp') === 'block') {
        blocks++
        reply(response, 201)
        if (blocks === 1) controller.abort()
      } else reply(response, 201)
    })
    const folder = await mkdtemp(join(tmpdir(), 'batch4-large-'))
    const file = join(folder, 'large.bin')
    await writeFile(file, Buffer.alloc(64, 67))
    try {
      let caught: unknown
      try {
        await azure(azureOptions(fake.endpoint, { blockSize: 8 })).putFile('large.bin', file, { signal: controller.signal })
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal(caught.code, 'FCT_E125')
      assert.equal(fake.requests.some((request) => request.url.searchParams.get('comp') === 'blocklist'), false)
      assert.ok(blocks < 8)
    } finally {
      await rm(folder, { recursive: true, force: true })
      await fake.close()
    }
  })
})

describe('azure error metadata', () => {
  it('copies x-ms-error-code into meta.errorCode without leaking the SAS', async () => {
    const secret = 'batch4-errorcode-secret'
    const fake = await fakeAzure((_request, response) => reply(response, 403, 'denied', { 'x-ms-error-code': 'AuthorizationFailure' }))
    try {
      const disk = azure(azureOptions(fake.endpoint, { sas: `?sv=1&sig=${secret}` }))
      let caught: unknown
      try {
        await disk.get('private.txt')
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal(caught.meta.errorCode, 'AuthorizationFailure')
      assert.equal(caught.message.includes(secret), false)
      assert.equal(JSON.stringify(caught.meta).includes(secret), false)
    } finally {
      await fake.close()
    }
  })

  it('leaves errorCode out when the response has no x-ms-error-code', async () => {
    const fake = await fakeAzure((_request, response) => reply(response, 500))
    try {
      let caught: unknown
      try {
        await azure(azureOptions(fake.endpoint)).get('x.txt')
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal('errorCode' in caught.meta, false)
    } finally {
      await fake.close()
    }
  })
})

describe('s3 list honours the signal', () => {
  it('rejects with FCT_E125 when the signal is already aborted, before any request', async () => {
    const calls: string[] = []
    const disk = s3({
      bucket: 'bucket',
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:9',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'secret',
      fetch: (async (input: string | URL | Request) => {
        calls.push(String(input))
        return new Response('<ListBucketResult/>', { status: 200 })
      }) as typeof fetch,
    })
    const controller = new AbortController()
    controller.abort()
    let caught: unknown
    try {
      for await (const entry of disk.list('', { signal: controller.signal })) assert.fail(`unexpected entry ${entry.path}`)
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught))
    assert.equal(caught.code, 'FCT_E125')
    assert.equal(calls.length, 0)
  })
})

describe('upload refusals for non-multipart requests are 415', () => {
  it('storeUploads and spoolUploads answer 415 FCT_E104 for a JSON body', async () => {
    const { storeUploads, spoolUploads } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-415-')) })
    const headers = { 'content-type': 'application/json' }
    const ctx = { headers: new Headers(headers), request: new Request('http://localhost/u', { method: 'POST', headers, body: '{}' }) }
    for (const run of [
      () => storeUploads(ctx, { disk, maxBytes: 1000, allowedTypes: ['image/png'] }),
      () => spoolUploads(ctx, { maxBytes: 1000, allowedTypes: ['image/png'] }),
    ]) {
      let caught: unknown
      try {
        await run()
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal(caught.code, 'FCT_E104')
      assert.equal(caught.status, 415)
    }
  })

  it('storeUpload answers 415 FCT_E104 for a non-multipart request', async () => {
    const { storeUpload } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-415-one-')) })
    const headers = { 'content-type': 'text/plain' }
    const ctx = { headers: new Headers(headers), request: new Request('http://localhost/u', { method: 'POST', headers, body: 'x' }) }
    let caught: unknown
    try {
      await storeUpload(ctx, 'file', { disk, maxBytes: 1000, allowedTypes: ['image/png'] })
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught))
    assert.equal(caught.code, 'FCT_E104')
    assert.equal(caught.status, 415)
  })
})

describe('checkExtension', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0, 0, 0, 0, 0])

  function upload(filename: string): Request {
    const boundary = 'b4boundary'
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`
    const tail = `\r\n--${boundary}--\r\n`
    const body = Buffer.concat([Buffer.from(head), Buffer.from(PNG), Buffer.from(tail)])
    return new Request('http://localhost/u', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body })
  }

  it('storeUploads refuses a mismatched extension by default', async () => {
    const { storeUploads } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-ext-')) })
    const request = upload('photo.pdf')
    let caught: unknown
    try {
      await storeUploads({ headers: request.headers, request }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'] })
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught))
    assert.equal(caught.code, 'FCT_E104')
    assert.equal(caught.status, 422)
  })

  it('storeUploads accepts a mismatched extension with checkExtension false and stores the sniffed extension', async () => {
    const { storeUploads } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-ext-off-')) })
    const request = upload('photo.pdf')
    const result = await storeUploads({ headers: request.headers, request }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'], checkExtension: false })
    assert.equal(result.files.length, 1)
    assert.match(result.files[0]?.path ?? '', /\.png$/)
  })

  it('storeUploads still refuses a disallowed type with checkExtension false', async () => {
    const { storeUploads } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-ext-type-')) })
    const request = upload('photo.png')
    let caught: unknown
    try {
      await storeUploads({ headers: request.headers, request }, { disk, maxBytes: 10_000, allowedTypes: ['application/pdf'], checkExtension: false })
    } catch (error) {
      caught = error
    }
    assert.ok(isFactoriaError(caught))
    assert.equal(caught.code, 'FCT_E104')
  })
})

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0, 0, 0, 0, 0])

/** A multipart request with boundary `b4limit`. */
function form(parts: { readonly name: string; readonly filename?: string; readonly body: string | Uint8Array }[]): Request {
  const chunks: Buffer[] = []
  for (const part of parts) {
    const disposition = part.filename === undefined ? `form-data; name="${part.name}"` : `form-data; name="${part.name}"; filename="${part.filename}"`
    chunks.push(Buffer.from(`--b4limit\r\nContent-Disposition: ${disposition}\r\nContent-Type: application/octet-stream\r\n\r\n`))
    chunks.push(typeof part.body === 'string' ? Buffer.from(part.body) : Buffer.from(part.body))
    chunks.push(Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from('--b4limit--\r\n'))
  return new Request('http://localhost/u', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b4limit' }, body: Buffer.concat(chunks) })
}

/** One PNG file in field `file`. */
const one = (): Request => form([{ name: 'file', filename: 'a.png', body: PNG_BYTES }])

/** Two PNG files in field `file`: over the default `maxFiles` of 1. */
const twoFiles = (): Request => form([{ name: 'file', filename: 'a.png', body: PNG_BYTES }, { name: 'file', filename: 'b.png', body: PNG_BYTES }])

async function refusalOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error) {
    return error
  }
  assert.fail('the upload was not refused')
}

describe('multipart limits: limitStatus and maxLabelLength', () => {
  it('storeUploads answers too many files with 400 by default and with 422 under limitStatus 422', async () => {
    const { storeUploads } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-limit-store-')) })
    const plain = twoFiles()
    const byDefault = await refusalOf(() => storeUploads({ headers: plain.headers, request: plain }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'] }))
    assert.ok(isFactoriaError(byDefault))
    assert.equal(byDefault.code, 'FCT_E124')
    assert.equal(byDefault.status, 400)

    const limited = twoFiles()
    const error = await refusalOf(() => storeUploads({ headers: limited.headers, request: limited }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'], limitStatus: 422 }))
    assert.ok(isFactoriaError(error))
    assert.equal(error.code, 'FCT_E124')
    assert.equal(error.status, 422)
    assert.equal(error.message, byDefault.message)
    assert.equal(error.meta.maxFiles, 1)
    assert.ok(isFactoriaError(error.cause))
    assert.equal(error.cause.status, 400)
  })

  it('spoolUploads answers too many files with 400 by default and with 422 under limitStatus 422', async () => {
    const { spoolUploads } = await import('../src/index.ts')
    const plain = twoFiles()
    const byDefault = await refusalOf(() => spoolUploads({ headers: plain.headers, request: plain }, { maxBytes: 10_000, allowedTypes: ['image/png'] }))
    assert.ok(isFactoriaError(byDefault))
    assert.equal(byDefault.code, 'FCT_E124')
    assert.equal(byDefault.status, 400)

    const limited = twoFiles()
    const error = await refusalOf(() => spoolUploads({ headers: limited.headers, request: limited }, { maxBytes: 10_000, allowedTypes: ['image/png'], limitStatus: 422 }))
    assert.ok(isFactoriaError(error))
    assert.equal(error.code, 'FCT_E124')
    assert.equal(error.status, 422)
  })

  it('a malformed body stays 400 with limitStatus 422, in storeUploads and spoolUploads', async () => {
    const { storeUploads, spoolUploads } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-limit-malformed-')) })
    const runs: ((request: Request) => Promise<unknown>)[] = [
      (request) => storeUploads({ headers: request.headers, request }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'], limitStatus: 422 }),
      (request) => spoolUploads({ headers: request.headers, request }, { maxBytes: 10_000, allowedTypes: ['image/png'], limitStatus: 422 }),
    ]
    for (const run of runs) {
      const request = new Request('http://localhost/u', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b4limit' }, body: 'garbage without a boundary' })
      const error = await refusalOf(() => run(request))
      assert.ok(isFactoriaError(error))
      assert.equal(error.code, 'FCT_E124')
      assert.equal(error.status, 400)
    }
  })

  it('a file over maxBytes is still 413 FCT_E043 with limitStatus 422', async () => {
    const { storeUploads, spoolUploads } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-limit-size-')) })
    const big = form([{ name: 'file', filename: 'big.png', body: PNG_BYTES }])
    const stored = await refusalOf(() => storeUploads({ headers: big.headers, request: big }, { disk, maxBytes: 20, allowedTypes: ['image/png'], limitStatus: 422 }))
    assert.ok(isFactoriaError(stored))
    assert.equal(stored.code, 'FCT_E043')
    assert.equal(stored.status, 413)

    const spooled = form([{ name: 'file', filename: 'big.png', body: PNG_BYTES }])
    const error = await refusalOf(() => spoolUploads({ headers: spooled.headers, request: spooled }, { maxBytes: 20, allowedTypes: ['image/png'], limitStatus: 422 }))
    assert.ok(isFactoriaError(error))
    assert.equal(error.code, 'FCT_E043')
    assert.equal(error.status, 413)
  })

  it('maxLabelLength keeps a 200-character label, and the default cuts it to 120, in every upload entry point', async () => {
    const { storeUploads, spoolUploads, storeUpload } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-label-')) })
    const name = `${'a'.repeat(196)}.png`
    const label = (): Request => form([{ name: 'file', filename: name, body: PNG_BYTES }])

    const kept = label()
    const stored = await storeUploads({ headers: kept.headers, request: kept }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'], maxLabelLength: 255 })
    assert.equal(stored.files[0]?.originalName, name)
    assert.match(stored.files[0]?.path ?? '', /^uploads\/[0-9a-f-]{36}\.png$/)

    const cut = label()
    const storedCut = await storeUploads({ headers: cut.headers, request: cut }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'] })
    assert.equal(storedCut.files[0]?.originalName, name.slice(0, 120))

    const keptSpool = label()
    await using spooledKept = await spoolUploads({ headers: keptSpool.headers, request: keptSpool }, { maxBytes: 10_000, allowedTypes: ['image/png'], maxLabelLength: 255 })
    assert.equal(spooledKept.files[0]?.name, name)

    const cutSpool = label()
    await using spooledCut = await spoolUploads({ headers: cutSpool.headers, request: cutSpool }, { maxBytes: 10_000, allowedTypes: ['image/png'] })
    assert.equal(spooledCut.files[0]?.name, name.slice(0, 120))

    const labelled = label()
    const single = await storeUpload({ headers: labelled.headers, request: labelled }, 'file', { disk, maxBytes: 10_000, allowedTypes: ['image/png'], maxLabelLength: 255 })
    assert.equal(single.originalName, name)
    const oneCut = label()
    const singleCut = await storeUpload({ headers: oneCut.headers, request: oneCut }, 'file', { disk, maxBytes: 10_000, allowedTypes: ['image/png'] })
    assert.equal(singleCut.originalName, name.slice(0, 120))
  })

  it('rejects an out-of-range limitStatus or maxLabelLength with a RangeError', async () => {
    const { storeUploads, spoolUploads, storeUpload } = await import('../src/index.ts')
    const disk = local({ root: await mkdtemp(join(tmpdir(), 'batch4-limit-invalid-')) })

    for (const bad of [500, '422']) {
      const request = one()
      await assert.rejects(storeUploads({ headers: request.headers, request }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'], limitStatus: bad as never }), RangeError)
      const spooled = one()
      await assert.rejects(spoolUploads({ headers: spooled.headers, request: spooled }, { maxBytes: 10_000, allowedTypes: ['image/png'], limitStatus: bad as never }), RangeError)
    }
    for (const bad of [0, 256, 1.5]) {
      const request = one()
      await assert.rejects(storeUploads({ headers: request.headers, request }, { disk, maxBytes: 10_000, allowedTypes: ['image/png'], maxLabelLength: bad }), RangeError)
      const spooled = one()
      await assert.rejects(spoolUploads({ headers: spooled.headers, request: spooled }, { maxBytes: 10_000, allowedTypes: ['image/png'], maxLabelLength: bad }), RangeError)
      const single = one()
      await assert.rejects(storeUpload({ headers: single.headers, request: single }, 'file', { disk, maxBytes: 10_000, allowedTypes: ['image/png'], maxLabelLength: bad }), RangeError)
    }
  })
})
