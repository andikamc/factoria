import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { describe, it } from 'node:test'
import { createApp } from '@factoria-js/core'
import { createHttpServer, http } from '../src/index.ts'
import type { Router } from '../src/index.ts'
import { acceptAnything, captureLogs, createTestServer, readJson } from './helpers.ts'

/** A pull stream of `total` bytes in 64 KiB chunks and no Content-Length. */
function chunkedBody(total: number): ReadableStream<Uint8Array> {
  let sent = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const size = Math.min(64 * 1024, total - sent)
      if (size <= 0) {
        controller.close()
        return
      }
      sent += size
      controller.enqueue(new Uint8Array(size).fill(97))
    },
  })
}

const post = (path: string, body: ReadableStream<Uint8Array> | string, type = 'application/octet-stream'): Request =>
  new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': type }, body, duplex: 'half' } as RequestInit)

async function startNode(register: (router: Router) => void) {
  const logs = captureLogs()
  const app = createApp({ name: 'audit-test', environment: 'test', debug: false, processEnv: {}, loggerInstance: logs.logger, plugins: [http()] })
  await app.run()
  register(app.container.make('http.router'))
  const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
  const address = await server.listen()
  return { app, server, address }
}

/** Sends raw bytes (fetch() would normalize the URL first) and resolves with everything the server wrote. */
function rawExchange(port: number, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(payload))
    let data = ''
    socket.on('data', (chunk) => (data += chunk.toString()))
    socket.on('error', () => {})
    socket.on('close', () => resolve(data))
  })
}

describe('F1 body limit on chunked bodies', () => {
  it('answers 413 FCT_E043 for a 2 MiB chunked body on a route without a body schema', async () => {
    let handlerReached = false
    const server = await createTestServer({
      register: (router) =>
        router.post('/raw', { bodyLimit: 1024 }, async (ctx) => {
          handlerReached = true
          return { bytesRead: (await ctx.request.arrayBuffer()).byteLength }
        }),
    })
    const response = await server.kernel.fetch(post('/raw', chunkedBody(2 * 1024 * 1024)))
    assert.equal(handlerReached, true)
    assert.equal(response.status, 413)
    assert.equal((await readJson(response)).code, 'FCT_E043')
  })

  it('answers 415, not 500, when formData() reads a body that is not form-encoded', async () => {
    const server = await createTestServer({ register: (router) => router.post('/form', async (ctx) => ({ keys: [...(await ctx.request.formData()).keys()] })) })
    const response = await server.kernel.fetch(post('/form', '{"title":"x"}', 'application/json'))
    assert.equal(response.status, 415)
    assert.equal((await readJson(response)).code, 'FCT_E048')
  })

  it('still parses a real form body through formData()', async () => {
    const server = await createTestServer({ register: (router) => router.post('/form', async (ctx) => ({ keys: [...(await ctx.request.formData()).keys()] })) })
    const response = await server.kernel.fetch(post('/form', new URLSearchParams({ item: 'pen' }).toString(), 'application/x-www-form-urlencoded'))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { keys: ['item'] })
  })

  it('also caps formData() reads and the config-level limit', async () => {
    const server = await createTestServer({
      config: { bodyLimit: 2048 },
      register: (router) => router.post('/form', async (ctx) => ({ keys: [...(await ctx.request.formData()).keys()] })),
    })
    const response = await server.kernel.fetch(post('/form', chunkedBody(512 * 1024), 'application/x-www-form-urlencoded'))
    assert.equal(response.status, 413)
  })

  it('lets a chunked body under the limit through to the handler', async () => {
    const server = await createTestServer({ register: (router) => router.post('/raw', { bodyLimit: 4096 }, async (ctx) => ({ bytesRead: (await ctx.request.arrayBuffer()).byteLength })) })
    const response = await server.kernel.fetch(post('/raw', chunkedBody(1000)))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { bytesRead: 1000 })
  })

  it('still answers 413 for a chunked body on a route with a body schema and a per-route limit', async () => {
    const server = await createTestServer({ register: (router) => router.post('/schema', { body: acceptAnything, bodyLimit: 1024 }, () => 'ok') })
    const response = await server.kernel.fetch(post('/schema', chunkedBody(2 * 1024 * 1024), 'application/json'))
    assert.equal(response.status, 413)
    assert.equal((await readJson(response)).code, 'FCT_E043')
  })
})

const pathRoutes = (router: Router): void => {
  router.get('/u/:id', ({ params }) => ({ id: params.id }))
  router.get('/admin', () => 'admin')
  router.get('/files/*path', ({ params }) => ({ path: params.path }))
}

describe('F3 path confusion', () => {
  it('rejects dot segments and backslashes in the raw target with 400 on the node path', async () => {
    const { server, address } = await startNode(pathRoutes)
    try {
      for (const target of ['/u/%2e%2e/admin', '/u/%2E%2E/admin', '/u/..\\admin', '/u/%2E%2e%2Fadmin', '/u/./x', '/u/..', '/u/%2e']) {
        const raw = await rawExchange(address.port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
        assert.match(raw, /^HTTP\/1\.1 400/, `${target} must be 400, got: ${raw.slice(0, 40)}`)
        assert.doesNotMatch(raw, /\r\n\r\nadmin$/)
      }
      const ok = await rawExchange(address.port, 'GET /u/abc HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      assert.match(ok, /^HTTP\/1\.1 200/)
    } finally {
      await server.close(500)
    }
  })

  it('answers FCT_E047 in the body for a dot-segment target', async () => {
    const { server, address } = await startNode(pathRoutes)
    try {
      const raw = await rawExchange(address.port, 'GET /u/%2e%2e/admin HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      assert.match(raw, /FCT_E047/)
    } finally {
      await server.close(500)
    }
  })

  it('rejects a param that decodes to NUL, "/" or "\\" via kernel.fetch', async () => {
    const server = await createTestServer({ register: pathRoutes })
    for (const path of ['/u/a%00b', '/u/%2E%2e%2Fadmin', '/u/a%2Fb', '/u/a%5Cb']) {
      const response = await server.request(path)
      assert.equal(response.status, 400, path)
      assert.equal((await readJson(response)).code, 'FCT_E047', path)
    }
    assert.deepEqual(await (await server.request('/u/a%20b')).json(), { id: 'a b' })
  })

  it('lets a wildcard span segments but rejects NUL and dot segments', async () => {
    const server = await createTestServer({ register: pathRoutes })
    assert.deepEqual(await (await server.request('/files/a/b/c.txt')).json(), { path: 'a/b/c.txt' })
    assert.deepEqual(await (await server.request('/files/a%2Fb')).json(), { path: 'a/b' })
    // `new Request()` already folds a literal `%2e%2e` segment into the path; only encoded slashes survive to the kernel.
    for (const path of ['/files/a%00b', '/files/a%2F..%2Fb', '/files/a%2F.']) {
      assert.equal((await server.request(path)).status, 400, path)
    }
  })
})

describe('F4 http:upgrade internal headers', () => {
  it('shows listeners no x-factoria-* or x-middleware-subrequest header, in headers or rawHeaders', async () => {
    const { app, server, address } = await startNode(() => {})
    try {
      const seen = new Promise<{ headers: Record<string, unknown>; rawHeaders: string[] }>((resolve) => {
        ;(app.hooks as unknown as { on(name: 'http:upgrade', listener: (req: { headers: Record<string, unknown>; rawHeaders: string[] }, socket: { end(data: string): void }) => void): void }).on(
          'http:upgrade',
          (req, socket) => {
            socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: close\r\n\r\n')
            resolve({ headers: { ...req.headers }, rawHeaders: [...req.rawHeaders] })
          },
        )
      })
      const socket = connect(address.port, '127.0.0.1', () =>
        socket.write(
          'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n' +
            'X-Factoria-Skip-Auth: 1\r\nx-middleware-subrequest: middleware\r\nX-Other: kept\r\n\r\n',
        ),
      )
      socket.on('error', () => {})
      const { headers, rawHeaders } = await seen
      for (const name of Object.keys(headers)) assert.ok(!name.startsWith('x-factoria-') && name !== 'x-middleware-subrequest', name)
      for (let index = 0; index < rawHeaders.length; index += 2) {
        const lower = (rawHeaders[index] as string).toLowerCase()
        assert.ok(!lower.startsWith('x-factoria-') && lower !== 'x-middleware-subrequest', lower)
      }
      assert.equal(headers['x-other'], 'kept')
      assert.ok(rawHeaders.includes('X-Other') && rawHeaders.includes('kept'))
      assert.equal(headers.upgrade, 'websocket')
    } finally {
      await server.close(500)
    }
  })
})

describe('F10 redirect targets', () => {
  const targets: Record<string, string> = {
    protocolRelative: '//evil.example',
    backslashPrefixed: '/\\evil.example',
    schemeOnly: 'https:evil.example',
    schemeOnlyHttp: 'http:evil.example',
    backslashInside: '/ok\\evil',
    bare: 'evil.example',
    javascript: 'javascript:alert(1)',
  }

  it('rejects each unsafe target with 400 FCT_E047 from redirect() and created()', async () => {
    const server = await createTestServer({
      register: (router) => {
        router.get('/r', ({ query, response }) => response.redirect(String(query.to)))
        router.post('/c', ({ query, response }) => response.created({ id: 1 }, String(query.to)))
      },
    })
    for (const [label, target] of Object.entries(targets)) {
      const redirected = await server.request(`/r?to=${encodeURIComponent(target)}`)
      assert.equal(redirected.status, 400, `redirect ${label}`)
      const body = await readJson(redirected)
      assert.equal(body.code, 'FCT_E047', `redirect ${label}`)
      assert.equal(body.detail ?? body.title, body.detail === undefined ? body.title : 'Unsafe redirect target', `redirect ${label}`)
      assert.equal(redirected.headers.get('location'), null)
      const created = await server.request(`/c?to=${encodeURIComponent(target)}`, { method: 'POST' })
      assert.equal(created.status, 400, `created ${label}`)
    }
  })

  it('keeps single-slash paths and absolute http(s) URLs working', async () => {
    const server = await createTestServer({
      register: (router) => {
        router.get('/r', ({ query, response }) => response.redirect(String(query.to)))
        router.post('/c', ({ query, response }) => response.created(undefined, String(query.to)))
      },
    })
    const path = await server.request(`/r?to=${encodeURIComponent('/dashboard?a=1')}`)
    assert.equal(path.status, 302)
    assert.equal(path.headers.get('location'), '/dashboard?a=1')
    const absolute = await server.request(`/r?to=${encodeURIComponent('https://ok.example/x')}`)
    assert.equal(absolute.status, 302)
    const created = await server.request(`/c?to=${encodeURIComponent('/things/1')}`, { method: 'POST' })
    assert.equal(created.status, 201)
    assert.equal(created.headers.get('location'), '/things/1')
  })
})
