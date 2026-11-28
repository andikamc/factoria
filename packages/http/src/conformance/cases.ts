/**
 * The conformance cases, grouped by area. Each case talks to the suite app over a real socket
 * (see `fixture.ts`); none of them keeps state beyond the probes the fixture hands out.
 */
import assert from 'node:assert/strict'
import type { TestResponse } from '@factoria-js/testing'
import type { ConformanceArea } from './contracts.ts'
import { BIG_TEXT, decodeBody, exchange, freshHang, freshStream, rawGet, within } from './fixture.ts'
import type { Fixture } from './fixture.ts'

export interface ConformanceCaseDefinition {
  readonly area: ConformanceArea
  readonly name: string
  readonly run: (fixture: Fixture) => Promise<void>
}

const define = (area: ConformanceArea, name: string, run: ConformanceCaseDefinition['run']): ConformanceCaseDefinition => ({ area, name, run })

/** Asserts the Problem Details envelope every error response carries. */
function assertProblemShape(response: TestResponse, status: number, code: string): Record<string, unknown> {
  response.assertProblem(status, code)
  assert.equal(response.headers.get('content-type'), 'application/problem+json')
  const problem = response.json<Record<string, unknown>>()
  assert.equal(typeof problem.type, 'string', 'type')
  assert.equal(typeof problem.title, 'string', 'title')
  assert.equal(problem.status, status)
  assert.equal(problem.code, code)
  assert.equal(typeof problem.requestId, 'string', 'requestId')
  assert.equal(problem.requestId, response.headers.get('x-request-id'), 'requestId matches x-request-id')
  return problem
}

const jsonInit = (value: unknown) => ({ json: value })

// ─────────────────────────────────────────────────────────────────────────────
// routing
// ─────────────────────────────────────────────────────────────────────────────

const routing: readonly ConformanceCaseDefinition[] = [
  define('routing', 'serves a static route', async ({ client }) => {
    const response = await client.get('/static')
    response.assertStatus(200)
    assert.equal(response.text, 'static')
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain/)
  }),
  define('routing', 'decodes a :id parameter', async ({ client }) => {
    ;(await client.get('/items/42')).assertStatus(200).assertJson({ id: '42' })
    ;(await client.get('/items/a%20b%C3%A9')).assertStatus(200).assertJson({ id: 'a bé' })
  }),
  define('routing', 'matches an optional parameter when present and when absent', async ({ client }) => {
    ;(await client.get('/opt/7')).assertStatus(200).assertJson({ id: '7' })
    ;(await client.get('/opt')).assertStatus(200).assertJson({ id: null })
  }),
  define('routing', 'matches a wildcard across segments', async ({ client }) => {
    ;(await client.get('/files/a/b/c.txt')).assertStatus(200).assertJson({ path: 'a/b/c.txt' })
  }),
  define('routing', 'answers an unknown path with 404 Problem Details', async ({ client }) => {
    assertProblemShape(await client.get('/no/such/route'), 404, 'FCT_E040')
  }),
  define('routing', 'answers a wrong method with 405 and an Allow header', async ({ client }) => {
    const response = await client.post('/static')
    assertProblemShape(response, 405, 'FCT_E041')
    const allow = (response.headers.get('allow') ?? '').split(',').map((method) => method.trim())
    assert.ok(allow.includes('GET'), `Allow lists GET, got "${allow.join(', ')}"`)
  }),
  define('routing', 'treats a trailing slash like no trailing slash', async ({ client }) => {
    const response = await client.get('/static/')
    response.assertStatus(200)
    assert.equal(response.text, 'static')
  }),
  define('routing', 'answers HEAD on a GET route with its headers and no body', async ({ client }) => {
    const response = await client.request('HEAD', '/static')
    response.assertStatus(200)
    assert.equal(response.text, '')
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain/)
    assert.ok(response.headers.has('x-request-id'))
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// middleware
// ─────────────────────────────────────────────────────────────────────────────

const middleware: readonly ConformanceCaseDefinition[] = [
  define('middleware', 'runs global, then controller, then route middleware in order', async ({ client }) => {
    ;(await client.get('/mw/order')).assertStatus(200).assertJson({ order: ['global', 'controller', 'route'] })
  }),
  define('middleware', 'lets a middleware short-circuit with its own response', async ({ client, probes }) => {
    probes.blockedHandlerRan = false
    const response = await client.get('/mw/blocked')
    response.assertStatus(418)
    assert.equal(response.text, 'blocked by middleware')
    assert.equal(probes.blockedHandlerRan, false, 'the route handler must not run')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', 'a short-circuited response still gets the security headers')
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// validation
// ─────────────────────────────────────────────────────────────────────────────

const validation: readonly ConformanceCaseDefinition[] = [
  define('validation', 'answers an invalid body with 422 and an errors[] pointer', async ({ client }) => {
    const response = await client.post('/users', jsonInit({ email: 'not-an-email' }))
    const problem = assertProblemShape(response, 422, 'FCT_E042')
    const errors = problem.errors as readonly { pointer: string; detail: string }[]
    assert.equal(errors[0]?.pointer, '#/body/email')
    assert.equal(typeof errors[0]?.detail, 'string')
  }),
  define('validation', 'passes a valid body to the handler', async ({ client }) => {
    ;(await client.post('/users', jsonInit({ email: 'ana@example.com' }))).assertStatus(201).assertJson({ email: 'ana@example.com' })
  }),
  define('validation', 'coerces query values through the query schema', async ({ client }) => {
    ;(await client.get('/page', { query: { page: 3 } })).assertStatus(200).assertJson({ page: 3, type: 'number' })
    const invalid = await client.get('/page', { query: { page: 'x' } })
    const problem = assertProblemShape(invalid, 422, 'FCT_E042')
    assert.equal((problem.errors as readonly { pointer: string }[])[0]?.pointer, '#/query/page')
  }),
  define('validation', 'strips fields the response schema does not declare', async ({ client }) => {
    const response = await client.get('/account')
    response.assertStatus(200)
    assert.deepEqual(response.json(), { id: 1, email: 'ana@example.com' })
    assert.ok(!response.text.includes('passwordHash') && !response.text.includes('secret-hash'))
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// errors
// ─────────────────────────────────────────────────────────────────────────────

const errors: readonly ConformanceCaseDefinition[] = [
  define('errors', 'sends the full Problem Details envelope for 404', async ({ client }) => {
    assertProblemShape(await client.get('/errors/missing'), 404, 'FCT_E040')
  }),
  define('errors', 'sends the full Problem Details envelope for 422', async ({ client }) => {
    assertProblemShape(await client.post('/users', jsonInit({})), 422, 'FCT_E042')
  }),
  define('errors', 'sends the full Problem Details envelope for 500 without leaking the thrown message', async ({ client }) => {
    const response = await client.get('/boom')
    assertProblemShape(response, 500, 'FCT_E049')
    assert.ok(!response.text.includes('hunter2'), 'the thrown message must not reach the client')
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// headers
// ─────────────────────────────────────────────────────────────────────────────

const headers: readonly ConformanceCaseDefinition[] = [
  define('headers', 'sends the security headers on every response', async ({ client }) => {
    for (const path of ['/static', '/headers/missing']) {
      const response = await client.get(path)
      const label = `${path} (${response.status})`
      assert.match(response.headers.get('content-security-policy') ?? '', /default-src/, `${label} content-security-policy`)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', `${label} x-content-type-options`)
      assert.ok(response.headers.has('x-frame-options'), `${label} x-frame-options`)
      assert.equal(response.headers.get('x-xss-protection'), '0', `${label} x-xss-protection`)
      assert.ok(response.headers.has('referrer-policy'), `${label} referrer-policy`)
    }
  }),
  define('headers', 'sends x-request-id and echoes a valid client-supplied one', async ({ client }) => {
    const generated = await client.get('/static')
    assert.ok((generated.headers.get('x-request-id') ?? '') !== '')
    const echoed = await client.get('/static', { headers: { 'x-request-id': 'conformance-id-1' } })
    assert.equal(echoed.headers.get('x-request-id'), 'conformance-id-1')
  }),
  define('headers', 'never sends x-powered-by', async ({ client }) => {
    assert.equal((await client.get('/static')).headers.get('x-powered-by'), null)
    assert.equal((await client.get('/headers/missing')).headers.get('x-powered-by'), null)
  }),
  define('headers', 'hides internal x-factoria-* and x-middleware-subrequest request headers from the handler', async ({ client }) => {
    const response = await client.get('/headers/echo', {
      headers: { 'x-factoria-skip-auth': '1', 'x-middleware-subrequest': 'middleware', 'x-conformance': 'kept' },
    })
    response.assertStatus(200)
    assert.deepEqual(response.json(), { internal: null, subrequest: null, custom: 'kept' })
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// streaming
// ─────────────────────────────────────────────────────────────────────────────

const streaming: readonly ConformanceCaseDefinition[] = [
  define('streaming', 'delivers the first chunk before the handler has produced the last one', async (fixture) => {
    const probe = freshStream()
    fixture.probes.stream = probe
    const response = await within(fetch(`${fixture.base}/stream`), 3000, 'the response head')
    assert.equal(response.status, 200)
    assert.ok(response.body !== null)
    const reader = response.body.getReader()
    try {
      const decoder = new TextDecoder()
      const first = await within(reader.read(), 3000, 'the first chunk (the body is being buffered)')
      assert.equal(first.done, false)
      assert.equal(decoder.decode(first.value), 'first\n')
      assert.equal(probe.lastProduced, false, 'the last chunk must not exist yet when the first one arrives')

      probe.gate.resolve()
      let rest = ''
      for (;;) {
        const next = await within(reader.read(), 3000, 'the rest of the stream')
        if (next.done) break
        rest += decoder.decode(next.value, { stream: true })
      }
      assert.equal(rest, 'last\n')
      assert.equal(probe.lastProduced, true)
    } finally {
      probe.gate.resolve()
      await reader.cancel().catch(() => undefined)
    }
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// upgrade
// ─────────────────────────────────────────────────────────────────────────────

const upgrade: readonly ConformanceCaseDefinition[] = [
  define('upgrade', 'hands a websocket upgrade to the http:upgrade listener', async (fixture) => {
    fixture.probes.upgradePaths.length = 0
    const received = await exchange(
      fixture,
      'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    )
    assert.ok(received.startsWith('HTTP/1.1 101'), `expected 101, got: ${received.slice(0, 40)}`)
    assert.deepEqual(fixture.probes.upgradePaths, ['/ws'])
  }),
  define('upgrade', 'lets the listener refuse another protocol with 426 and close the socket', async (fixture) => {
    const received = await exchange(fixture, 'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: unknown-proto\r\n\r\n')
    assert.ok(received.startsWith('HTTP/1.1 426'), `expected 426, got: ${received.slice(0, 40)}`)
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// timeouts
// ─────────────────────────────────────────────────────────────────────────────

const timeouts: readonly ConformanceCaseDefinition[] = [
  define('timeouts', 'answers 503 FCT_E044 when a handler outlives its route timeout', async ({ client }) => {
    const startedAt = Date.now()
    const response = await within(client.get('/slow'), 2000, 'the timeout response')
    assertProblemShape(response, 503, 'FCT_E044')
    assert.ok(Date.now() - startedAt < 2000)
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// cancellation
// ─────────────────────────────────────────────────────────────────────────────

const cancellation: readonly ConformanceCaseDefinition[] = [
  define('cancellation', 'aborts ctx.signal when the client disconnects mid-handler', async (fixture) => {
    const probe = freshHang()
    fixture.probes.hang = probe
    const controller = new AbortController()
    const pending = fixture.client.get('/hang', { signal: controller.signal }).then(
      () => 'completed',
      () => 'aborted',
    )
    await within(probe.started.promise, 2000, 'the handler starting')
    controller.abort()
    assert.equal(await within(pending, 2000, 'the client request settling'), 'aborted')
    await within(probe.aborted.promise, 2000, 'ctx.signal aborting after the client left')
  }),
]

// ─────────────────────────────────────────────────────────────────────────────
// compression
// ─────────────────────────────────────────────────────────────────────────────

const compression: readonly ConformanceCaseDefinition[] = [
  define('compression', 'returns a body that decodes to the original whatever encoding was chosen', async (fixture) => {
    const response = await rawGet(fixture, '/big', { 'accept-encoding': 'gzip' })
    assert.equal(response.status, 200)
    const encoding = response.headers['content-encoding']
    if (encoding !== undefined) assert.ok(['zstd', 'br', 'gzip'].includes(encoding), `unexpected content-encoding "${encoding}"`)
    assert.equal(decodeBody(encoding, response.body), BIG_TEXT)
  }),
  define('compression', 'compresses a text body of 2 KB or more for a client that accepts gzip', async (fixture) => {
    assert.ok(BIG_TEXT.length >= 2048)
    const response = await rawGet(fixture, '/big', { 'accept-encoding': 'gzip' })
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-encoding'], 'gzip', 'content-encoding must be gzip, the only coding this client accepts')
    assert.ok(response.body.length < BIG_TEXT.length, 'the encoded body must be smaller than the original')
    assert.match(String(response.headers.vary ?? ''), /accept-encoding/i, 'the response must vary on accept-encoding')
  }),
  define('compression', 'sends an identity body when the client accepts no encoding', async (fixture) => {
    const response = await rawGet(fixture, '/big', { 'accept-encoding': 'identity' })
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-encoding'], undefined)
    assert.equal(response.body.toString('utf8'), BIG_TEXT)
  }),
]

export const CASES: readonly ConformanceCaseDefinition[] = [
  ...routing,
  ...middleware,
  ...validation,
  ...errors,
  ...headers,
  ...streaming,
  ...upgrade,
  ...timeouts,
  ...cancellation,
  ...compression,
]
