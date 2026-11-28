/**
 * The app the conformance suite serves, and the helpers its cases use to talk to it over real sockets.
 * One fixture is built in `before` and closed in `after`; cases share it and never mutate global state.
 */
import { request as nodeRequest } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import { connect } from 'node:net'
import type { Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib'
import { definePlugin } from '@factoria-js/core'
import type { HttpContext, StandardSchemaV1 } from '@factoria-js/core'
import { createTestApp, createTestClient } from '@factoria-js/testing'
import type { TestApp, TestClient } from '@factoria-js/testing'
import type { HttpDriver, Middleware, Router } from '../contracts.ts'
import { createHttpServer } from '../plugin.ts'
import type { HttpServer } from '../plugin.ts'
import { defineController, get } from '../router.ts'

// ─────────────────────────────────────────────────────────────────────────────
// Small async helpers
// ─────────────────────────────────────────────────────────────────────────────

export interface Deferred {
  readonly promise: Promise<void>
  resolve(): void
}

export function deferred(): Deferred {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { promise, resolve: () => resolve() }
}

/** Rejects with `what` when `promise` has not settled within `ms`; the guard timer never outlives the call. */
export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  const cancel = new AbortController()
  const guard = sleep(ms, undefined, { signal: cancel.signal }).then(() => {
    throw new Error(`${what} did not happen within ${ms} ms`)
  })
  try {
    return await Promise.race([promise, guard])
  } finally {
    cancel.abort()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-test probes: routes read these at call time, cases replace them before a request.
// ─────────────────────────────────────────────────────────────────────────────

export interface Probes {
  stream: { gate: Deferred; lastProduced: boolean }
  hang: { started: Deferred; aborted: Deferred }
  blockedHandlerRan: boolean
  upgradePaths: string[]
}

export const freshStream = (): Probes['stream'] => ({ gate: deferred(), lastProduced: false })
export const freshHang = (): Probes['hang'] => ({ started: deferred(), aborted: deferred() })

// ─────────────────────────────────────────────────────────────────────────────
// Standard Schemas written by hand, so the published suite does not depend on @factoria-js/validator.
// ─────────────────────────────────────────────────────────────────────────────

function schemaOf<Output>(validate: (value: unknown) => StandardSchemaV1.Result<Output>): StandardSchemaV1<unknown, Output> {
  return { '~standard': { version: 1, vendor: 'factoria-conformance', validate } }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `{ email }` where the email contains an `@`. */
const signupBody = schemaOf<{ email: string }>((value) => {
  if (isRecord(value) && typeof value.email === 'string' && value.email.includes('@')) return { value: { email: value.email } }
  return { issues: [{ message: 'Invalid email', path: ['email'] }] }
})

/** `?page=3` is coerced to the number 3. */
const pageQuery = schemaOf<{ page: number }>((value) => {
  const page = isRecord(value) ? Number(value.page) : Number.NaN
  if (Number.isInteger(page) && page > 0) return { value: { page } }
  return { issues: [{ message: 'page must be a positive integer', path: ['page'] }] }
})

/** Output keeps `id` and `email` only: anything else (a password hash) is dropped. */
const publicAccount = schemaOf<{ id: number; email: string }>((value) => {
  if (isRecord(value) && typeof value.id === 'number' && typeof value.email === 'string') return { value: { id: value.id, email: value.email } }
  return { issues: [{ message: 'Not an account' }] }
})

// ─────────────────────────────────────────────────────────────────────────────
// Routes and middleware
// ─────────────────────────────────────────────────────────────────────────────

/** The array `ctx.state.order` collects middleware labels in. */
function trail(ctx: HttpContext): string[] {
  const existing = ctx.state.order
  if (Array.isArray(existing)) return existing as string[]
  const created: string[] = []
  ctx.state.order = created
  return created
}

const recording =
  (label: string): Middleware =>
  async (ctx, next) => {
    trail(ctx).push(label)
    return next()
  }

const globalMiddleware = recording('global')

/** Large enough (4000 bytes) to be over any sensible compression threshold. */
export const BIG_TEXT = 'factoria conformance text '.repeat(160)

function registerRoutes(router: Router, probes: Probes): void {
  // routing
  router.get('/static', () => 'static')
  router.get('/items/:id', ({ params }) => ({ id: params.id }))
  router.get('/opt/:id?', ({ params }) => ({ id: params.id ?? null }))
  router.get('/files/*path', ({ params }) => ({ path: params.path }))

  // middleware: global → controller → route
  router.controller(
    defineController('conformance.mw', {
      prefix: '/mw',
      use: [recording('controller')],
      routes: {
        order: get('/order', { use: [recording('route')] }, ({ state }) => ({ order: state.order })),
        blocked: get(
          '/blocked',
          {
            use: [
              () => Promise.resolve(new Response('blocked by middleware', { status: 418, headers: { 'content-type': 'text/plain' } })),
            ],
          },
          () => {
            probes.blockedHandlerRan = true
            return 'unreachable'
          },
        ),
      },
    }),
  )

  // validation
  router.post('/users', { body: signupBody }, ({ body, response }) => response.created({ email: body.email }))
  router.get('/page', { query: pageQuery }, ({ query }) => ({ page: query.page, type: typeof query.page }))
  router.get('/account', { response: publicAccount }, () => ({ id: 1, email: 'ana@example.com', passwordHash: 'secret-hash' }))

  // errors
  router.get('/boom', () => {
    throw new Error('db password is hunter2')
  })

  // headers
  router.get('/headers/echo', ({ headers }) => ({
    internal: headers.get('x-factoria-skip-auth'),
    subrequest: headers.get('x-middleware-subrequest'),
    custom: headers.get('x-conformance'),
  }))

  // streaming: `text/event-stream` is never compressed, so chunks are not held back by an encoder.
  router.get('/stream', ({ response }) => {
    const probe = probes.stream
    return response.stream(
      (async function* () {
        yield 'first\n'
        await probe.gate.promise
        probe.lastProduced = true
        yield 'last\n'
      })(),
      { contentType: 'text/event-stream' },
    )
  })

  // timeouts and cancellation
  router.get('/slow', { timeout: 100 }, () => new Promise<string>(() => {}))
  router.get('/hang', ({ signal }) => {
    const probe = probes.hang
    probe.started.resolve()
    return new Promise<string>((resolve) => {
      const finish = (): void => {
        probe.aborted.resolve()
        resolve('aborted')
      }
      if (signal.aborted) finish()
      else signal.addEventListener('abort', finish, { once: true })
    })
  })

  // compression
  router.get('/big', () => BIG_TEXT)
}

// ─────────────────────────────────────────────────────────────────────────────
// Fixture lifecycle
// ─────────────────────────────────────────────────────────────────────────────

export interface Fixture {
  readonly base: string
  readonly port: number
  readonly client: TestClient
  readonly probes: Probes
  /** Raw sockets opened by `exchange`; any still open are destroyed on close. */
  readonly sockets: Set<Socket>
  readonly server: HttpServer
  readonly testApp: TestApp
}

/** Boots the suite app, then listens with `driver` on 127.0.0.1 and an ephemeral port. */
export async function startFixture(driver: HttpDriver): Promise<Fixture> {
  const probes: Probes = { stream: freshStream(), hang: freshHang(), blockedHandlerRan: false, upgradePaths: [] }

  // A WebSocket upgrade is answered 101; any other protocol gets 426 and the socket is destroyed.
  const upgradePlugin = definePlugin({
    name: '@factoria-js/http-conformance-upgrade',
    boot({ hooks }) {
      hooks.on('http:upgrade', (req, socket) => {
        if (req.headers.upgrade?.toLowerCase() === 'websocket') {
          probes.upgradePaths.push(req.url ?? '')
          socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n')
          return
        }
        socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        socket.destroy()
      })
    },
  })

  const testApp = await createTestApp({ plugins: [upgradePlugin()], routes: (router) => registerRoutes(router, probes) })
  try {
    const server = await createHttpServer(testApp.app, { driver, host: '127.0.0.1', port: 0, middleware: [globalMiddleware] })
    const address = await server.listen()
    const base = `http://127.0.0.1:${address.port}`
    return { base, port: address.port, client: createTestClient((request) => fetch(request), { baseUrl: base }), probes, sockets: new Set(), server, testApp }
  } catch (error) {
    await testApp.close()
    throw error
  }
}

/** Destroys leftover raw sockets, stops the server, then shuts the app down. */
export async function stopFixture(fixture: Fixture): Promise<void> {
  for (const socket of fixture.sockets) socket.destroy()
  fixture.sockets.clear()
  try {
    await fixture.server.close(2000)
  } finally {
    await fixture.testApp.close()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Raw transport helpers (what `fetch` cannot express)
// ─────────────────────────────────────────────────────────────────────────────

/** Writes `payload` to a new socket and resolves with everything the server sent before the socket closed. */
export function exchange(fixture: Fixture, payload: string, limit = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(fixture.port, '127.0.0.1', () => socket.write(payload))
    fixture.sockets.add(socket)
    let received = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`The server did not close the socket within ${limit} ms`))
    }, limit)
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1')
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      clearTimeout(timer)
      fixture.sockets.delete(socket)
      resolve(received)
    })
  })
}

export interface RawResponse {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

/** A GET over a fresh `node:http` connection, with the body kept as received (`fetch` would decompress it). */
export function rawGet(fixture: Fixture, path: string, headers: Record<string, string>): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = nodeRequest(
      { host: '127.0.0.1', port: fixture.port, path, headers: { ...headers, connection: 'close' }, agent: false, timeout: 5000 },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('The request timed out')))
    req.on('error', reject)
    req.end()
  })
}

/** Decodes a `Content-Encoding` the server may choose; `undefined` means identity. */
export function decodeBody(encoding: string | undefined, body: Buffer): string {
  switch (encoding) {
    case undefined:
      return body.toString('utf8')
    case 'gzip':
      return gunzipSync(body).toString('utf8')
    case 'br':
      return brotliDecompressSync(body).toString('utf8')
    case 'zstd':
      return zstdDecompressSync(body).toString('utf8')
    default:
      throw new Error(`Unsupported content-encoding "${encoding}"`)
  }
}
