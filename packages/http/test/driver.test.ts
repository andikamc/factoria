import assert from 'node:assert/strict'
import { request as nodeRequest } from 'node:http'
import { connect } from 'node:net'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApp } from '@factoria-js/core'
import { createHttpServer, http, node } from '../src/index.ts'
import type { Router } from '../src/index.ts'
import { captureLogs } from './helpers.ts'

/** Polls `condition` every 5 ms; fails after `timeout` ms instead of hanging. */
async function waitFor(condition: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeout} ms`)
    await sleep(5)
  }
}

async function startServer(register: (router: Router) => void, config: Parameters<typeof createHttpServer>[1] = {}) {
  const logs = captureLogs()
  const app = createApp({ name: 'driver-test', environment: 'test', debug: false, processEnv: {}, loggerInstance: logs.logger, plugins: [http()] })
  await app.run()
  register(app.container.make('http.router'))
  const server = await createHttpServer(app, { host: '127.0.0.1', port: 0, ...config })
  const address = await server.listen()
  return { app, server, address, base: `http://127.0.0.1:${address.port}`, logs }
}

describe('node driver', () => {
  it('listens on port 0 and round-trips real requests, including a JSON body', async () => {
    const { server, base } = await startServer((router) => {
      router.get('/hello/:name', ({ params }) => ({ hello: params.name }))
      router.post('/echo', { body: { '~standard': { version: 1, vendor: 't', validate: (value: unknown) => ({ value }) } } }, ({ body }) => body)
    })
    try {
      const hello = await fetch(`${base}/hello/world`)
      assert.equal(hello.status, 200)
      assert.deepEqual(await hello.json(), { hello: 'world' })
      assert.equal(hello.headers.get('x-powered-by'), null)
      assert.equal(hello.headers.get('x-content-type-options'), 'nosniff')

      const echo = await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: [1, 2] }) })
      assert.deepEqual(await echo.json(), { a: [1, 2] })

      const missing = await fetch(`${base}/missing`)
      assert.equal(missing.status, 404)
      assert.equal(missing.headers.get('content-type'), 'application/problem+json')
    } finally {
      await server.close(1000)
    }
  })

  it('writes multiple Set-Cookie headers as separate headers', async () => {
    const { server, base } = await startServer((router) =>
      router.get('/c', ({ response }) => {
        response.headers.append('set-cookie', 'a=1; Path=/')
        response.headers.append('set-cookie', 'b=2; Path=/')
        return 'ok'
      }),
    )
    try {
      assert.deepEqual((await fetch(`${base}/c`)).headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/'])
    } finally {
      await server.close(1000)
    }
  })

  it('streams the response body without buffering it', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { server, address } = await startServer((router) =>
      router.get('/sse', ({ response }) =>
        response.stream(
          (async function* () {
            yield 'data: first\n\n'
            await gate
            yield 'data: second\n\n'
          })(),
          { contentType: 'text/event-stream' },
        ),
      ),
    )
    try {
      const firstChunk = await new Promise<string>((resolve, reject) => {
        const req = nodeRequest({ host: '127.0.0.1', port: address.port, path: '/sse' }, (res) => {
          assert.equal(res.headers['content-type'], 'text/event-stream')
          res.once('data', (chunk: Buffer) => {
            resolve(chunk.toString())
            // The first event arrived while the generator is still blocked: nothing was buffered.
            release()
            res.resume()
          })
        })
        req.on('error', reject)
        req.end()
      })
      assert.equal(firstChunk, 'data: first\n\n')
    } finally {
      release()
      await server.close(1000)
    }
  })

  it('close() lets an in-flight request finish, then refuses new connections', async () => {
    const { server, base } = await startServer((router) =>
      router.get('/slow', async () => {
        await sleep(150)
        return 'finished'
      }),
    )
    try {
      const inFlight = fetch(`${base}/slow`).then((response) => response.text())
      // Wait for the request to reach the kernel instead of guessing a delay: on a loaded runner a
      // fixed sleep can fire first, and a failed assertion here used to leave the server listening.
      await waitFor(() => server.kernel.inFlight === 1)
      const closing = server.close(2000)
      assert.equal(await inFlight, 'finished')
      await closing
      assert.equal(server.kernel.inFlight, 0)
      await assert.rejects(fetch(`${base}/slow`))
    } finally {
      await server.close(500)
    }
  })

  it('close() force-closes connections that outlive the timeout', async () => {
    const { server, base } = await startServer((router) => router.get('/hang', { timeout: 5000 }, () => new Promise<string>(() => {})))
    try {
      const pending = fetch(`${base}/hang`).then(
        () => 'completed',
        () => 'dropped',
      )
      await waitFor(() => server.kernel.inFlight === 1)
      const started = Date.now()
      await server.close(100)
      assert.ok(Date.now() - started < 1500)
      assert.equal(await pending, 'dropped')
    } finally {
      await server.close(100)
    }
  })

  it('answers 503 with Connection: close once stopAccepting() was called', async () => {
    const { server, base } = await startServer((router) => router.get('/x', () => 'x'))
    try {
      server.kernel.stopAccepting()
      const response = await fetch(`${base}/x`)
      assert.equal(response.status, 503)
      assert.equal(response.headers.get('connection'), 'close')
    } finally {
      await server.close(500)
    }
  })

  it('answers 400 for a malformed request target without crashing the server', async () => {
    const { server, address, base } = await startServer((router) => router.get('/x', () => 'x'))
    try {
      const raw = await new Promise<string>((resolve) => {
        const socket = connect(address.port, '127.0.0.1', () => socket.write('GET http://evil.example/x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'))
        let data = ''
        socket.on('data', (chunk) => (data += chunk.toString()))
        socket.on('close', () => resolve(data))
      })
      assert.match(raw, /^HTTP\/1\.1 400/)
      assert.equal((await fetch(`${base}/x`)).status, 200)
    } finally {
      await server.close(500)
    }
  })
})

describe('client disconnect', () => {
  it('aborts ctx.signal when the client goes away', async () => {
    let abortedAt: number | undefined
    const { server, address } = await startServer((router) =>
      router.get('/wait', ({ signal }) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            abortedAt = Date.now()
            resolve('aborted')
          })
        }),
      ),
    )
    try {
      const socket = connect(address.port, '127.0.0.1')
      socket.write('GET /wait HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
      await sleep(60)
      assert.equal(abortedAt, undefined)
      socket.destroy()
      await sleep(100)
      assert.notEqual(abortedAt, undefined)
    } finally {
      await server.close(500)
    }
  })
})

describe('upgrade', () => {
  it('answers 426 and destroys the socket when nobody listens for http:upgrade', async () => {
    const { server, address } = await startServer(() => {})
    try {
      const raw = await new Promise<string>((resolve) => {
        const socket = connect(address.port, '127.0.0.1', () =>
          socket.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n'),
        )
        let data = ''
        socket.on('data', (chunk) => (data += chunk.toString()))
        socket.on('close', () => resolve(data))
      })
      assert.match(raw, /^HTTP\/1\.1 426 Upgrade Required/)
    } finally {
      await server.close(500)
    }
  })

  it('emits http:upgrade when a listener exists', async () => {
    const { app, server, address } = await startServer(() => {})
    try {
      const upgraded = new Promise<string | undefined>((resolve) => {
        ;(app.hooks as unknown as { on(name: 'http:upgrade', listener: (req: { url?: string }, socket: { end(data: string): void }) => void): void }).on(
          'http:upgrade',
          (req, socket) => {
            socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: close\r\n\r\n')
            resolve(req.url)
          },
        )
      })
      const socket = connect(address.port, '127.0.0.1', () =>
        socket.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n'),
      )
      socket.on('error', () => {})
      assert.equal(await upgraded, '/ws')
    } finally {
      await server.close(500)
    }
  })
})

describe('graceful shutdown', () => {
  it('app.shutdown() drains in-flight requests and closes the driver via app:terminating', async () => {
    const { app, server, base } = await startServer((router) =>
      router.get('/slow', async () => {
        await sleep(100)
        return 'done'
      }),
    )
    try {
      const inFlight = fetch(`${base}/slow`).then((response) => response.text())
      await waitFor(() => server.kernel.inFlight === 1)
      const result = await app.shutdown('test')
      assert.equal(result.exitCode, 0)
      assert.equal(await inFlight, 'done')
      assert.equal(server.driver.native, undefined)
      await assert.rejects(fetch(`${base}/slow`))
    } finally {
      // close() is idempotent; this only matters when an assertion failed before shutdown ran.
      await server.close(500)
    }
  })
})

describe('driver options', () => {
  it('rejects http2 without TLS material', () => {
    assert.throws(() => node({ http2: true }), { code: 'FCT_E011' })
  })

  it('exposes the driver contract', () => {
    const driver = node()
    assert.equal(driver.name, 'node')
    assert.equal(driver.streaming, true)
    assert.equal(driver.native, undefined)
  })
})
