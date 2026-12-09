import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { azure } from '../src/index.ts'
import type { AzureDiskOptions } from '../src/azure.ts'

interface RequestRecord {
  readonly method: string
  readonly url: URL
  readonly headers: import('node:http').IncomingHttpHeaders
  readonly body: Buffer
}

interface FakeServer {
  readonly requests: RequestRecord[]
  readonly endpoint: string
  close(): Promise<void>
}

async function fakeServer(respond: (request: RequestRecord, response: import('node:http').ServerResponse) => void | Promise<void>): Promise<FakeServer> {
  const requests: RequestRecord[] = []
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = []
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
    incoming.on('end', () => {
      const record: RequestRecord = {
        method: incoming.method ?? 'GET',
        url: new URL(incoming.url ?? '/', `http://${incoming.headers.host}`),
        headers: incoming.headers,
        body: Buffer.concat(chunks),
      }
      requests.push(record)
      void respond(record, outgoing)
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

function send(response: import('node:http').ServerResponse, status: number, body = '', headers: Record<string, string> = {}): void {
  response.writeHead(status, headers)
  response.end(body)
}

function options(endpoint: string, extra: Partial<AzureDiskOptions> = {}): AzureDiskOptions {
  return { endpoint, container: 'test-container', sas: '?sv=1&sig=distinctive-sas-secret', retries: 0, ...extra }
}

describe('azure Blob disk (fake server)', () => {
  it('puts and gets a small blob with the Azure version and SAS query', async () => {
    const data = new Map<string, Buffer>()
    const fake = await fakeServer((request, response) => {
      const key = request.url.pathname.split('/').slice(2).join('/')
      if (request.method === 'PUT') {
        data.set(key, request.body)
        send(response, 201)
      } else if (request.method === 'GET') {
        const body = data.get(key)
        if (body === undefined) send(response, 404)
        else send(response, 200, body.toString(), { 'content-length': String(body.byteLength) })
      } else send(response, 405)
    })
    try {
      const disk = azure(options(fake.endpoint, { prefix: 'uploads' }))
      await disk.put('hello.txt', 'hello', { contentType: 'text/plain' })
      assert.deepEqual(await disk.get('hello.txt'), new TextEncoder().encode('hello'))
      assert.equal(fake.requests[0]?.headers['x-ms-version'], '2021-08-06')
      assert.equal(fake.requests[0]?.url.searchParams.get('sig'), 'distinctive-sas-secret')
      assert.equal(fake.requests[0]?.url.pathname, '/test-container/uploads/hello.txt')
      assert.equal(fake.requests[0]?.headers['x-ms-blob-content-type'], 'text/plain')
      assert.equal(disk.url('hello.txt'), `${fake.endpoint}/test-container/uploads/hello.txt`)
    } finally {
      await fake.close()
    }
  })

  it('streams a local file into equal-length block IDs then commits the block list', async () => {
    const data = new Map<string, Buffer>()
    const blockIds: string[] = []
    const fake = await fakeServer((request, response) => {
      const comp = request.url.searchParams.get('comp')
      if (comp === 'block') {
        const blockId = request.url.searchParams.get('blockid') ?? ''
        blockIds.push(blockId)
        data.set(blockId, request.body)
        send(response, 201)
      } else if (comp === 'blocklist') {
        const ids = [...request.body.toString().matchAll(/<Latest>([^<]+)<\/Latest>/g)].map(([, id]) => id ?? '')
        send(response, 201)
        assert.deepEqual(ids, blockIds)
      } else send(response, 400)
    })
    const folder = await mkdtemp(join(tmpdir(), 'azure-test-'))
    const file = join(folder, 'large.bin')
    const payload = Buffer.alloc(19, 65)
    await writeFile(file, payload)
    try {
      const disk = azure(options(fake.endpoint, { blockSize: 8 }))
      await disk.putFile('large.bin', file)
      const blocks = fake.requests.filter((request) => request.url.searchParams.get('comp') === 'block')
      const commit = fake.requests.find((request) => request.url.searchParams.get('comp') === 'blocklist')
      assert.equal(blocks.length, 3)
      assert.equal(commit?.method, 'PUT')
      assert.deepEqual(blockIds.map((id) => Buffer.from(id, 'base64').toString()), ['00000001', '00000002', '00000003'])
      assert.equal(new Set(blockIds.map((id) => id.length)).size, 1)
      assert.deepEqual(Buffer.concat(blockIds.map((id) => data.get(id) ?? Buffer.alloc(0))), payload)
    } finally {
      await fake.close()
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('reads stat metadata from HEAD', async () => {
    const fake = await fakeServer((_request, response) => send(response, 200, '', {
      'content-length': '42',
      'last-modified': 'Mon, 02 Jan 2006 15:04:05 GMT',
      'content-type': 'text/plain',
      etag: '"abc"',
    }))
    try {
      const info = await azure(options(fake.endpoint)).stat('info.txt')
      assert.equal(fake.requests[0]?.method, 'HEAD')
      assert.equal(info.size, 42)
      assert.equal(info.contentType, 'text/plain')
      assert.equal(info.lastModified.toISOString(), '2006-01-02T15:04:05.000Z')
      assert.equal(info.etag, '"abc"')
    } finally {
      await fake.close()
    }
  })

  it('deleting a missing blob does not fail', async () => {
    const fake = await fakeServer((_request, response) => send(response, 404))
    try {
      await azure(options(fake.endpoint)).delete('missing.txt')
      assert.equal(fake.requests.length, 1)
    } finally {
      await fake.close()
    }
  })

  it('lists recursively and non-recursively across two marker pages', async () => {
    const fake = await fakeServer((request, response) => {
      const recursive = request.url.searchParams.has('delimiter') === false
      const secondPage = request.url.searchParams.get('marker') === 'next&marker'
      if (!secondPage) {
        const xml = recursive
          ? `<EnumerationResults><Blobs><Blob><Name>docs/a.txt</Name></Blob></Blobs><NextMarker>next&amp;marker</NextMarker></EnumerationResults>`
          : `<EnumerationResults><Blobs><BlobPrefix><Name>docs/sub/</Name></BlobPrefix><Blob><Name>docs/a.txt</Name></Blob></Blobs><NextMarker>next&amp;marker</NextMarker></EnumerationResults>`
        send(response, 200, xml)
      } else {
        const xml = recursive
          ? `<EnumerationResults><Blobs><Blob><Name>docs/sub/b.txt</Name></Blob></Blobs><NextMarker></NextMarker></EnumerationResults>`
          : `<EnumerationResults><Blobs><Blob><Name>docs/z.txt</Name></Blob></Blobs><NextMarker></NextMarker></EnumerationResults>`
        send(response, 200, xml)
      }
    })
    try {
      const disk = azure(options(fake.endpoint))
      const direct: string[] = []
      for await (const entry of disk.list('docs')) direct.push(`${entry.type}:${entry.path}`)
      assert.deepEqual(direct, ['directory:docs/sub', 'file:docs/a.txt', 'file:docs/z.txt'])
      assert.equal(fake.requests[1]?.url.searchParams.get('marker'), 'next&marker')
      fake.requests.length = 0
      const recursive: string[] = []
      for await (const entry of disk.list('docs', { recursive: true })) recursive.push(`${entry.type}:${entry.path}`)
      assert.deepEqual(recursive, ['file:docs/a.txt', 'directory:docs/sub', 'file:docs/sub/b.txt'])
      assert.equal(fake.requests.length, 2)
    } finally {
      await fake.close()
    }
  })

  it('polls a pending copy until it succeeds', async () => {
    let heads = 0
    const fake = await fakeServer((request, response) => {
      if (request.method === 'PUT') send(response, 202, '', { 'x-ms-copy-status': 'pending' })
      else if (request.method === 'HEAD') {
        heads++
        send(response, 200, '', { 'x-ms-copy-status': heads === 1 ? 'pending' : 'success' })
      } else send(response, 405)
    })
    try {
      const disk = azure(options(fake.endpoint))
      await disk.copy('from.txt', 'to.txt')
      assert.deepEqual(fake.requests.map((request) => request.method), ['PUT', 'HEAD', 'HEAD'])
      assert.equal(fake.requests[0]?.headers['x-ms-copy-source']?.includes('sig=distinctive-sas-secret'), true)
      assert.equal(fake.requests[0]?.headers['x-ms-version'], '2021-08-06')
    } finally {
      await fake.close()
    }
  })

  it('retries a 503 then succeeds', async () => {
    let count = 0
    const fake = await fakeServer((_request, response) => {
      count++
      send(response, count === 1 ? 503 : 201)
    })
    try {
      await azure(options(fake.endpoint, { retries: 1 })).put('retry.txt', 'ok')
      assert.equal(count, 2)
    } finally {
      await fake.close()
    }
  })

  it('aborts promptly during retry backoff', async () => {
    const fake = await fakeServer((_request, response) => send(response, 503))
    const controller = new AbortController()
    const disk = azure(options(fake.endpoint, { retries: 3 }))
    try {
      const start = Date.now()
      const writing = disk.put('abort.txt', 'x', { signal: controller.signal })
      setTimeout(() => controller.abort(), 20)
      await assert.rejects(writing, (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E125')
      assert.ok(Date.now() - start < 500)
    } finally {
      await fake.close()
    }
  })

  it('validates account, endpoint, container and SAS options', async () => {
    assert.throws(() => azure({ container: 'test-container', sas: 'x' } as AzureDiskOptions), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    assert.throws(() => azure({ account: 'account', endpoint: 'https://localhost', container: 'test-container', sas: 'x' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    assert.throws(() => azure({ endpoint: 'http://example.test', container: 'test-container', sas: 'x' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    assert.throws(() => azure({ account: 'account', container: 'test-container', sas: '  ' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    for (const container of ['ab', '-abc', 'abc-', 'a--b', 'ABC']) {
      assert.throws(() => azure({ account: 'account', container, sas: 'x' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    }
    assert.throws(() => azure({ account: 'account', container: 'valid-container', sas: '' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
    assert.throws(() => azure({ account: 'account', container: 'valid-container', sas: 'x', blockSize: 0 }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E104')
  })

  it('streams DFS putFile using create, positional appends, and flush', async () => {
    const fake = await fakeServer((_request, response) => send(response, 201))
    const folder = await mkdtemp(join(tmpdir(), 'azure-dfs-test-'))
    const file = join(folder, 'large.bin')
    const payload = Buffer.from('abcdefghijklmnopqrst')
    await writeFile(file, payload)
    try {
      await azure(options(fake.endpoint, { mode: 'dfs', prefix: 'uploads', blockSize: 8 })).putFile('large.bin', file)
      assert.deepEqual(fake.requests.map((request) => [request.method, request.url.searchParams.get('resource'), request.url.searchParams.get('action'), request.url.searchParams.get('position')]), [
        ['PUT', 'file', null, null],
        ['PATCH', null, 'append', '0'],
        ['PATCH', null, 'append', '8'],
        ['PATCH', null, 'append', '16'],
        ['PATCH', null, 'flush', '20'],
      ])
      assert.deepEqual(fake.requests.map((request) => request.headers['x-ms-write'] ?? null), [null, 'append', 'append', 'append', 'flush'])
      assert.deepEqual(fake.requests.slice(1, 4).map((request) => request.body), [payload.subarray(0, 8), payload.subarray(8, 16), payload.subarray(16)])
      assert.ok(fake.requests.every((request) => request.url.pathname === '/test-container/uploads/large.bin'))
    } finally {
      await fake.close()
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('lists DFS paths across continuation pages', async () => {
    const fake = await fakeServer((request, response) => {
      if (request.url.searchParams.get('continuation') === 'next&token') {
        send(response, 200, JSON.stringify({ paths: [{ name: 'uploads/docs/sub/b.txt', isDirectory: false }] }))
      } else {
        send(response, 200, JSON.stringify({ paths: [{ name: 'uploads/docs/sub', isDirectory: true }, { name: 'uploads/docs/a.txt', isDirectory: false }] }), { 'x-ms-continuation': 'next&token' })
      }
    })
    try {
      const disk = azure(options(fake.endpoint, { mode: 'dfs', prefix: 'uploads' }))
      const entries: string[] = []
      for await (const entry of disk.list('docs', { recursive: true })) entries.push(`${entry.type}:${entry.path}`)
      assert.deepEqual(entries, ['directory:docs/sub', 'file:docs/a.txt', 'file:docs/sub/b.txt'])
      assert.equal(fake.requests.length, 2)
      assert.equal(fake.requests[0]?.url.searchParams.get('resource'), 'filesystem')
      assert.equal(fake.requests[0]?.url.searchParams.get('directory'), 'uploads/docs')
      assert.equal(fake.requests[0]?.url.searchParams.get('recursive'), 'true')
      assert.equal(fake.requests[1]?.url.searchParams.get('continuation'), 'next&token')
    } finally {
      await fake.close()
    }
  })

  it('renames DFS paths without putting the SAS in the source header', async () => {
    const fake = await fakeServer((_request, response) => send(response, 201))
    try {
      const disk = azure(options(fake.endpoint, { mode: 'dfs', prefix: 'uploads' }))
      await disk.move('folder/a b.txt', 'folder/c.txt')
      const request = fake.requests[0]
      assert.equal(request?.method, 'PUT')
      assert.equal(request?.url.pathname, '/test-container/uploads/folder/c.txt')
      assert.equal(request?.headers['x-ms-rename-source'], '/test-container/uploads/folder/a%20b.txt')
      assert.equal(request?.headers['x-ms-rename-source']?.includes('sig='), false)
    } finally {
      await fake.close()
    }
  })

  it('deletes DFS directories recursively', async () => {
    const fake = await fakeServer((_request, response) => send(response, 202))
    try {
      const disk = azure(options(fake.endpoint, { mode: 'dfs', prefix: 'uploads' }))
      await disk.deleteDirectory('archive/old')
      assert.equal(fake.requests[0]?.method, 'DELETE')
      assert.equal(fake.requests[0]?.url.pathname, '/test-container/uploads/archive/old')
      assert.equal(fake.requests[0]?.url.searchParams.get('recursive'), 'true')
    } finally {
      await fake.close()
    }
  })

  it('never leaks the SAS through DFS errors or url()', async () => {
    const secret = 'dfs-signature-secret-987'
    const fake = await fakeServer((_request, response) => send(response, 403, 'denied'))
    try {
      const disk = azure(options(fake.endpoint, { mode: 'dfs', sas: `?sv=1&sig=${secret}` }))
      let caught: unknown
      try {
        await disk.get('private.txt')
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      assert.equal(caught.message.includes(secret), false)
      assert.equal(JSON.stringify(caught.meta).includes(secret), false)
      assert.equal(disk.url('private.txt').includes(secret), false)
    } finally {
      await fake.close()
    }
  })

  it('defaults account-backed DFS disks to the DFS endpoint', () => {
    const disk = azure({ account: 'storageaccount', container: 'test-container', sas: 'sig=value', mode: 'dfs' })
    assert.equal(disk.url('file.txt'), 'https://storageaccount.dfs.core.windows.net/test-container/file.txt')
  })

  it('never leaks the SAS through errors, metadata or url()', async () => {
    const secret = 'sensitive-signature-abc123'
    const fake = await fakeServer((_request, response) => send(response, 403, 'denied'))
    try {
      const disk = azure(options(fake.endpoint, { sas: `?sv=1&sig=${secret}` }))
      let caught: unknown
      try {
        await disk.get('private.txt')
      } catch (error) {
        caught = error
      }
      assert.ok(isFactoriaError(caught))
      const message = caught.message
      assert.equal(message.includes(secret), false)
      assert.equal(JSON.stringify(caught.meta).includes(secret), false)
      assert.equal(disk.url('private.txt').includes(secret), false)
    } finally {
      await fake.close()
    }
  })
})

