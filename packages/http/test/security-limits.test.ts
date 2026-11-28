import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { inject, InjectionToken } from '@factoria-js/core'
import { schema } from '@factoria-js/validator'
import type { Middleware, Router } from '../src/index.ts'
import { acceptAnything, createTestServer, readJson } from './helpers.ts'

const json = (body: string): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body })

describe('security headers', () => {
  it('sets the defaults, no x-powered-by, and no HSTS over plain http', async () => {
    const server = await createTestServer({ register: (router) => router.get('/', () => 'hi') })
    const response = await server.request('/')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
    assert.equal(response.headers.get('x-xss-protection'), '0')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(response.headers.get('content-security-policy'), "default-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'")
    assert.equal(response.headers.get('x-powered-by'), null)
    assert.equal(response.headers.get('strict-transport-security'), null)
    assert.ok(response.headers.get('x-request-id'))
  })

  it('sends HSTS over https, and behind a trusted proxy only', async () => {
    const trusted = await createTestServer({ config: { trustProxy: true }, register: (router) => router.get('/', () => 'hi') })
    const viaProxy = await trusted.request('/', { headers: { 'x-forwarded-proto': 'https' } })
    assert.equal(viaProxy.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains')

    const untrusted = await createTestServer({ register: (router) => router.get('/', () => 'hi') })
    assert.equal((await untrusted.request('/', { headers: { 'x-forwarded-proto': 'https' } })).headers.get('strict-transport-security'), null)

    const direct = await untrusted.kernel.fetch(new Request('https://localhost/'))
    assert.ok(direct.headers.get('strict-transport-security'))
  })

  it('matches trustProxy entries against IPv4-mapped IPv6 peers in both directions', async () => {
    const register = (router: Router): void => {
      router.get('/', ({ clientIp }) => clientIp ?? '')
    }
    const forwarded = { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.7' } }
    const plain = await createTestServer({ config: { trustProxy: ['10.0.0.9'] }, register })
    const mappedPeer = await plain.kernel.fetch(new Request('http://localhost/', forwarded), { remoteAddress: '::ffff:10.0.0.9' })
    assert.equal(mappedPeer.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains')
    assert.equal(await mappedPeer.text(), '203.0.113.7')

    const mapped = await createTestServer({ config: { trustProxy: ['::FFFF:10.0.0.9'] }, register })
    const plainPeer = await mapped.kernel.fetch(new Request('http://localhost/', forwarded), { remoteAddress: '10.0.0.9' })
    assert.ok(plainPeer.headers.get('strict-transport-security'))
    assert.equal(await plainPeer.text(), '203.0.113.7')

    const stranger = await plain.kernel.fetch(new Request('http://localhost/', forwarded), { remoteAddress: '::ffff:10.0.0.8' })
    assert.equal(stranger.headers.get('strict-transport-security'), null)
    assert.equal(await stranger.text(), '::ffff:10.0.0.8')
  })

  it('lets handler-set headers win, honours options, and covers error responses', async () => {
    const server = await createTestServer({
      config: { securityHeaders: { frameOptions: 'SAMEORIGIN', referrerPolicy: false } },
      register: (router) => router.get('/', ({ response }) => response.text('x', { headers: { 'x-frame-options': 'DENY', 'x-powered-by': 'express' } })),
    })
    const response = await server.request('/')
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
    assert.equal(response.headers.get('x-powered-by'), null)
    assert.equal(response.headers.get('referrer-policy'), null)
    const notFound = await server.request('/missing')
    assert.equal(notFound.status, 404)
    assert.equal(notFound.headers.get('x-frame-options'), 'SAMEORIGIN')
    assert.equal(notFound.headers.get('x-content-type-options'), 'nosniff')
  })

  it('uses a safe client x-request-id and replaces an unsafe one', async () => {
    const server = await createTestServer({ register: (router) => router.get('/', ({ requestId }) => requestId) })
    const good = await server.request('/', { headers: { 'x-request-id': 'abc-123_X.y' } })
    assert.equal(await good.text(), 'abc-123_X.y')
    assert.equal(good.headers.get('x-request-id'), 'abc-123_X.y')
    for (const bad of ['has space', 'a'.repeat(129), 'semi;colon']) {
      const response = await server.request('/', { headers: { 'x-request-id': bad } })
      assert.notEqual(await response.text(), bad)
    }
  })
})

describe('internal header stripping', () => {
  it('cannot bypass a middleware that trusts x-factoria-skip-auth', async () => {
    const seen: (string | null)[] = []
    const auth: Middleware = (ctx, next) => {
      seen.push(ctx.headers.get('x-factoria-skip-auth'), ctx.request.headers.get('x-middleware-subrequest'))
      if (ctx.headers.get('x-factoria-skip-auth') === '1') return next()
      return Promise.resolve(Response.json({ error: 'unauthorized' }, { status: 401 }))
    }
    const server = await createTestServer({ register: (router) => router.get('/secret', { use: [auth] }, () => 'secret') })
    const response = await server.request('/secret', { headers: { 'x-factoria-skip-auth': '1', 'x-middleware-subrequest': 'middleware', 'X-Factoria-Other': 'y' } })
    assert.equal(response.status, 401)
    assert.deepEqual(seen, [null, null])
  })

  it('strips custom prefixes too, before hooks see the request', async () => {
    const { httpHooks } = await import('./helpers.ts')
    const server = await createTestServer({ config: { internalHeaderPrefixes: ['x-internal-'] }, register: (router) => router.get('/', ({ headers }) => ({ a: headers.get('x-internal-a'), b: headers.get('x-factoria-b') })) })
    let seenInHook: string | null = 'unset'
    httpHooks(server.app.hooks).on('http:request', (ctx) => {
      seenInHook = ctx.headers.get('x-internal-a')
    })
    const response = await server.request('/', { headers: { 'x-internal-a': '1', 'x-factoria-b': '2' } })
    assert.deepEqual(await response.json(), { a: null, b: '2' })
    assert.equal(seenInHook, null)
  })
})

describe('limits and timeouts', () => {
  it('answers 413 for a 2 MB JSON body, by Content-Length and by stream', async () => {
    const server = await createTestServer({ register: (router) => router.post('/x', { body: acceptAnything }, () => 'ok') })
    const big = JSON.stringify({ blob: 'a'.repeat(2 * 1024 * 1024) })
    const byLength = await server.request('/x', json(big))
    assert.equal(byLength.status, 413)
    assert.equal((await readJson(byLength)).code, 'FCT_E043')

    // No Content-Length: a streamed body is cut off at the limit.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(512 * 1024).fill(97))
      },
    })
    const streamed = await server.kernel.fetch(new Request('http://localhost/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit))
    assert.equal(streamed.status, 413)
  })

  it('accepts a body under the limit and honours a per-route bodyLimit', async () => {
    const server = await createTestServer({
      register: (router) => {
        router.post('/ok', { body: acceptAnything }, ({ body }) => ({ size: JSON.stringify(body).length }))
        router.post('/small', { body: acceptAnything, bodyLimit: 20 }, () => 'ok')
      },
    })
    assert.equal((await server.request('/ok', json(JSON.stringify({ a: 'b'.repeat(1000) })))).status, 200)
    assert.equal((await server.request('/small', json(JSON.stringify({ a: 'b'.repeat(100) })))).status, 413)
  })

  it('answers 503 FCT_E044 when the handler outlives the route timeout, without waiting for it', async () => {
    let finished = false
    const server = await createTestServer({
      register: (router) =>
        router.get('/slow', { timeout: 50 }, async () => {
          await sleep(400)
          finished = true
          return 'late'
        }),
    })
    const started = Date.now()
    const response = await server.request('/slow')
    assert.equal(response.status, 503)
    assert.equal((await readJson(response)).code, 'FCT_E044')
    assert.ok(Date.now() - started < 300, 'responded before the handler finished')
    assert.equal(finished, false)
  })

  it('applies config.requestTimeout when a route sets none', async () => {
    const server = await createTestServer({ config: { requestTimeout: 40 }, register: (router) => router.get('/slow', () => sleep(300).then(() => 'late')) })
    assert.equal((await server.request('/slow')).status, 503)
  })
})

describe('cancellation', () => {
  it('aborts ctx.signal on timeout with an FCT_E044 reason', async () => {
    let aborted = false
    let seen: AbortSignal | undefined
    const server = await createTestServer({
      register: (router) =>
        router.get('/wait', { timeout: 40 }, ({ signal }) => {
          seen = signal
          signal.addEventListener('abort', () => (aborted = true))
          return new Promise<string>(() => {})
        }),
    })
    assert.equal((await server.request('/wait')).status, 503)
    assert.equal(aborted, true)
    assert.equal(seen?.aborted, true)
    assert.equal((seen?.reason as { code?: unknown } | undefined)?.code, 'FCT_E044')
  })

  it('aborts ctx.signal when the caller aborts the fetch signal', async () => {
    const controller = new AbortController()
    let reason: unknown
    const server = await createTestServer({
      register: (router) =>
        router.get('/wait', ({ signal }) =>
          new Promise<string>((resolve) => {
            signal.addEventListener('abort', () => {
              reason = signal.aborted
              resolve('stopped')
            })
          }),
        ),
    })
    const pending = server.kernel.fetch(new Request('http://localhost/wait'), { signal: controller.signal })
    await sleep(20)
    controller.abort()
    assert.equal(await (await pending).text(), 'stopped')
    assert.equal(reason, true)
  })
})

describe('prototype-pollution safe input', () => {
  it('drops __proto__ and constructor keys and builds prototype-less objects', async () => {
    let captured: unknown
    const server = await createTestServer({
      register: (router) =>
        router.post('/p', { body: acceptAnything }, (ctx) => {
          captured = ctx.body
          return { proto: Object.getPrototypeOf(ctx.body), params: Object.getPrototypeOf(ctx.params), query: Object.getPrototypeOf(ctx.query) }
        }),
    })
    const response = await server.request(
      '/p?__proto__=1&a=2',
      json('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},"nested":{"__proto__":{"x":1},"ok":1},"list":[{"__proto__":{"y":1}}]}'),
    )
    assert.deepEqual(await response.json(), { proto: null, params: null, query: null })
    assert.equal(Object.getPrototypeOf(captured), null)
    assert.deepEqual(Object.keys(captured as object).toSorted(), ['list', 'nested'])
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.equal(({} as Record<string, unknown>).polluted2, undefined)
    assert.equal(({} as Record<string, unknown>).x, undefined)
    const nested = (captured as { nested: object; list: object[] }).nested
    assert.equal(Object.getPrototypeOf(nested), null)
    assert.equal(Object.getPrototypeOf((captured as { list: object[] }).list[0]), null)
  })

  it('keeps ctx.state prototype-less', async () => {
    const server = await createTestServer({ register: (router) => router.get('/s', ({ state }) => ({ proto: Object.getPrototypeOf(state) })) })
    assert.deepEqual(await (await server.request('/s')).json(), { proto: null })
  })
})

describe('inject() in handlers', () => {
  it('resolves an app singleton inside a handler and across await', async () => {
    class Counter {
      value = 0
    }
    const Greeting = new InjectionToken<string>('Greeting')
    const server = await createTestServer({
      register: (router) =>
        router.get('/count', async () => {
          await sleep(1)
          const counter = inject(Counter)
          counter.value++
          return { count: counter.value, greeting: inject(Greeting) }
        }),
    })
    server.app.container.singleton(Counter).instance(Greeting, 'hello')
    await server.request('/count')
    assert.deepEqual(await (await server.request('/count')).json(), { count: 2, greeting: 'hello' })
  })

  it('keeps concurrent request contexts apart', async () => {
    const { currentContext } = await import('@factoria-js/core')
    const server = await createTestServer({
      register: (router) =>
        router.get('/id/:n', async ({ params, requestId }) => {
          await sleep(params.n === '1' ? 20 : 2)
          return { requestId, current: currentContext()?.requestId }
        }),
    })
    const [a, b] = await Promise.all([server.request('/id/1'), server.request('/id/2')])
    const [first, second] = [await readJson(a), await readJson(b)]
    assert.equal(first.requestId, first.current)
    assert.equal(second.requestId, second.current)
    assert.notEqual(first.requestId, second.requestId)
    void schema
  })
})
