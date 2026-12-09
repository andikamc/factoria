import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import type { ProblemDetails } from '@factoria-js/core'
import { createTestServer, readJson } from './helpers.ts'

const boom = (router: { get: (path: string, handler: () => unknown) => unknown }) => {
  router.get('/boom', () => {
    throw new Error('db password is hunter2')
  })
}

describe('errorFormat', () => {
  it('leaves the default Problem Details unchanged when it is not set', async () => {
    const server = await createTestServer({ register: boom })
    const response = await server.request('/boom')
    assert.equal(response.status, 500)
    assert.equal(response.headers.get('content-type'), 'application/problem+json')
    const problem = await readJson(response)
    assert.equal(problem.code, 'FCT_E049')
    assert.equal(problem.detail, undefined)
  })

  it('sends the Response that the formatter returns', async () => {
    const server = await createTestServer({
      register: boom,
      config: { errorFormat: () => new Response('<h1>oops</h1>', { status: 503, headers: { 'content-type': 'text/html' } }) },
    })
    const response = await server.request('/boom')
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('content-type'), 'text/html')
    assert.equal(await response.text(), '<h1>oops</h1>')
  })

  it('sends a returned ProblemDetails as Problem Details with its own status and body', async () => {
    const custom: ProblemDetails = { type: 'urn:acme:error:oops', title: 'Acme error', status: 418, code: 'ACME_1', requestId: 'r-1' }
    const server = await createTestServer({ register: boom, config: { errorFormat: () => custom } })
    const response = await server.request('/boom')
    assert.equal(response.status, 418)
    assert.equal(response.headers.get('content-type'), 'application/problem+json')
    assert.deepEqual(await readJson(response), custom)
  })

  it('falls back to the default body when the formatter returns undefined', async () => {
    const server = await createTestServer({ register: boom, config: { errorFormat: () => undefined } })
    const response = await server.request('/boom')
    assert.equal(response.status, 500)
    assert.equal((await readJson(response)).code, 'FCT_E049')
  })

  it('falls back to the default body and logs when the formatter throws', async () => {
    const server = await createTestServer({
      register: boom,
      config: {
        errorFormat: () => {
          throw new Error('formatter broke')
        },
      },
    })
    const response = await server.request('/boom')
    assert.equal(response.status, 500)
    assert.equal((await readJson(response)).code, 'FCT_E049')
    const logged = server.logs.lines.find((line) => line.msg === 'errorFormat threw; the default error body is used')
    assert.ok(logged, 'the formatter failure is logged with that message')
    assert.equal((logged.err as { message: string }).message, 'formatter broke')
  })

  it('keeps the deprecation headers on a formatted error answer', async () => {
    const server = await createTestServer({
      register: (router) =>
        router.get(
          '/old',
          { deprecated: { at: '2026-01-01T00:00:00Z', link: 'https://docs.example.com/migrate' } },
          () => {
            throw new FactoriaError('FCT_E050', 'handler failed', { status: 500 })
          },
        ),
      config: { errorFormat: () => new Response('custom', { status: 500 }) },
    })
    const response = await server.request('/old')
    assert.equal(await response.text(), 'custom')
    assert.ok(response.headers.get('deprecation'))
    assert.match(response.headers.get('link') ?? '', /^<https:\/\/docs\.example\.com\/migrate>; rel="deprecation"/)
  })

  it('still sends the allow header on FCT_E041 when a ProblemDetails is returned', async () => {
    const server = await createTestServer({
      register: (router) => router.get('/static', () => 'ok'),
      config: { errorFormat: (problem) => ({ ...problem, title: 'Custom title' }) },
    })
    const response = await server.request('/static', { method: 'POST' })
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('content-type'), 'application/problem+json')
    assert.equal((await readJson(response)).title, 'Custom title')
    assert.ok((response.headers.get('allow') ?? '').includes('GET'))
  })

  it('sets the headers a thrown error declares in meta.headers on the Problem Details answer', async () => {
    const server = await createTestServer({
      register: (router) =>
        router.get('/busy', () => {
          throw new FactoriaError('FCT_E092', 'Too many requests.', { status: 429, expose: true, meta: { headers: { 'retry-after': '7' } } })
        }),
    })
    const response = await server.request('/busy')
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '7')
    assert.equal(response.headers.get('content-type'), 'application/problem+json')
    assert.equal((await readJson(response)).code, 'FCT_E092')
  })

  it('adds meta.headers to a custom body that errorFormat returns as ProblemDetails', async () => {
    const server = await createTestServer({
      register: (router) =>
        router.group({ errorFormat: (problem) => ({ ...problem, title: 'Slow down' }) }, (group) =>
          group.get('/busy', () => {
            throw new FactoriaError('FCT_E092', 'Too many requests.', { status: 429, expose: true, meta: { headers: { 'retry-after': '7' } } })
          }),
        ),
    })
    const response = await server.request('/busy')
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '7')
    assert.equal((await readJson(response)).title, 'Slow down')
  })

  it('keeps a header that the errorFormat Response already sets', async () => {
    const server = await createTestServer({
      register: (router) =>
        router.get('/busy', () => {
          throw new FactoriaError('FCT_E092', 'Too many requests.', { status: 429, expose: true, meta: { headers: { 'retry-after': '7' } } })
        }),
      config: { errorFormat: () => new Response('wait', { status: 429, headers: { 'retry-after': '9' } }) },
    })
    const response = await server.request('/busy')
    assert.equal(await response.text(), 'wait')
    assert.equal(response.headers.get('retry-after'), '9')
  })

  it('never lets meta.headers set content-type, set-cookie, content-length, transfer-encoding or connection', async () => {
    const server = await createTestServer({
      register: (router) =>
        router.get('/bad', () => {
          throw new FactoriaError('FCT_E050', 'handler failed', {
            status: 500,
            meta: { headers: { 'set-cookie': 'x=1', 'content-type': 'text/plain', 'content-length': '1', 'transfer-encoding': 'chunked', connection: 'close', 'x-ok': 'yes' } },
          })
        }),
    })
    const response = await server.request('/bad')
    assert.equal(response.headers.get('set-cookie'), null)
    assert.equal(response.headers.get('content-type'), 'application/problem+json')
    assert.equal(response.headers.get('transfer-encoding'), null)
    assert.equal(response.headers.get('x-ok'), 'yes')
  })

  it('inherits GroupOptions.errorFormat (inner group wins, route-level wins over group and server)', async () => {
    const server = await createTestServer({
      config: { errorFormat: () => new Response('server', { status: 500 }) },
      register: (router) => {
        router.get('/server-only', () => {
          throw new Error('fail')
        })
        router.group({ errorFormat: () => new Response('outer', { status: 500 }) }, (outer) => {
          outer.get('/outer', () => {
            throw new Error('fail')
          })
          outer.group({ errorFormat: () => new Response('inner', { status: 500 }) }, (inner) => {
            inner.get('/inner', () => {
              throw new Error('fail')
            })
            inner.get('/route', { errorFormat: () => new Response('route', { status: 500 }) }, () => {
              throw new Error('fail')
            })
          })
        })
      },
    })
    assert.equal(await (await server.request('/server-only')).text(), 'server')
    assert.equal(await (await server.request('/outer')).text(), 'outer')
    assert.equal(await (await server.request('/inner')).text(), 'inner')
    assert.equal(await (await server.request('/route')).text(), 'route')
  })
})
