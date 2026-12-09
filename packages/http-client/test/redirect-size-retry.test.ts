import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createHttpClient } from '../src/index.ts'
import type { HttpTransport, ResolvedAddress } from '../src/index.ts'

const publicResolver = async (): Promise<readonly ResolvedAddress[]> => [{ address: '93.184.216.34', family: 4 }]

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

/** Answers the first hop with a redirect to `location`, then records every later hop's headers. */
function redirectOnce(location: string, seen: Headers[]): HttpTransport {
  return async (request) => {
    seen.push(new Headers(request.headers))
    if (seen.length === 1) return new Response(null, { status: 302, headers: { location } })
    return new Response('done')
  }
}

const DEFAULT_SECRET_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'api-key', 'x-auth-token', 'x-access-token']

test('cross-origin redirect drops the credential and API-key headers (plain object, mixed case)', async () => {
  const seen: Headers[] = []
  const client = createHttpClient({ resolver: publicResolver, transport: redirectOnce('https://other.test/b', seen) })
  const response = await client.userUrl('https://example.test/a', {
    headers: {
      Authorization: 'Bearer s',
      Cookie: 'sid=1',
      'Proxy-Authorization': 'Basic p',
      'X-Api-Key': 'k1',
      'Api-Key': 'k2',
      'X-Auth-Token': 't1',
      'X-Access-Token': 't2',
      'X-Trace': 'keep',
    },
  })
  assert.equal(await response.text(), 'done')
  assert.equal(seen[0]?.get('x-api-key'), 'k1')
  for (const name of DEFAULT_SECRET_HEADERS) assert.equal(seen[1]?.get(name), null, `${name} must not follow a cross-origin redirect`)
  assert.equal(seen[1]?.get('x-trace'), 'keep', 'non-secret headers still follow the redirect')
})

test('client-level and per-request sensitiveHeaders are dropped cross-origin, case-insensitively', async () => {
  const seen: Headers[] = []
  const client = createHttpClient({ resolver: publicResolver, transport: redirectOnce('https://other.test/b', seen), sensitiveHeaders: ['X-Tenant-Secret'] })
  await client.userUrl('https://example.test/a', { headers: { 'x-tenant-secret': 'a', 'X-Session-Key': 'b', 'X-Trace': 'keep' }, sensitiveHeaders: ['x-session-key'] })
  assert.equal(seen[1]?.get('x-tenant-secret'), null)
  assert.equal(seen[1]?.get('x-session-key'), null)
  assert.equal(seen[1]?.get('x-trace'), 'keep')
})

test('same-origin redirect keeps every header, including secret ones', async () => {
  const seen: Headers[] = []
  const client = createHttpClient({ resolver: publicResolver, transport: redirectOnce('/b', seen), sensitiveHeaders: ['x-tenant-secret'] })
  await client.userUrl('https://example.test/a', { headers: { Authorization: 'Bearer s', 'X-Api-Key': 'k', 'X-Tenant-Secret': 'x' } })
  assert.equal(seen[1]?.get('authorization'), 'Bearer s')
  assert.equal(seen[1]?.get('x-api-key'), 'k')
  assert.equal(seen[1]?.get('x-tenant-secret'), 'x')
})

test('untrusted redirect from https to http is refused with FCT_E106 naming the downgrade and the sanitized URL', async () => {
  const seen: string[] = []
  const transport: HttpTransport = async (request) => {
    seen.push(request.url)
    if (request.url.startsWith('https://')) return new Response(null, { status: 302, headers: { location: 'http://example.test/x?token=secret' } })
    return new Response('leak')
  }
  const client = createHttpClient({ resolver: publicResolver, transport })
  const error = await rejectsWith(client.userUrl('https://example.test/a'), 'FCT_E106')
  assert.match(error.message, /downgrades https to http/)
  assert.match(error.message, /http:\/\/example\.test\/x/)
  assert.doesNotMatch(error.message, /token=secret/)
  assert.deepEqual(seen, ['https://example.test/a'])
})

test('trusted redirect from https to http is still followed, and credentials are dropped', async () => {
  const headersSeen: Array<string | null> = []
  const transport: HttpTransport = async (request) => {
    headersSeen.push(request.headers.get('authorization'))
    if (request.url.startsWith('https://')) return new Response(null, { status: 302, headers: { location: 'http://example.test/x' } })
    return new Response('done')
  }
  const client = createHttpClient({ transport })
  const response = await client.get('https://example.test/a', { headers: { authorization: 'Bearer s' } })
  assert.equal(await response.text(), 'done')
  assert.deepEqual(headersSeen, ['Bearer s', null])
})

function chunkedResponse(chunks: number, size: number): Response {
  let sent = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === chunks) {
          controller.close()
          return
        }
        sent += 1
        controller.enqueue(new Uint8Array(size))
      },
    }),
    { status: 200 },
  )
}

test('a declared Content-Length above maxResponseBytes is refused before the body is read', async () => {
  let pulls = 0
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        pulls += 1
        return new Promise(() => {})
      },
    },
    { highWaterMark: 0 },
  )
  const transport: HttpTransport = async () => new Response(body, { status: 200, headers: { 'content-length': '11' } })
  const client = createHttpClient({ transport, maxResponseBytes: 10 })
  await rejectsWith(client.get('https://api.x/big'), 'FCT_E107')
  assert.equal(pulls, 0, 'the body must not be read')
})

test('a chunked body without Content-Length is cut once the running total exceeds the cap', async () => {
  const client = createHttpClient({ transport: async () => chunkedResponse(4, 4), maxResponseBytes: 10 })
  const response = await client.get('https://api.x/stream')
  await rejectsWith(response.arrayBuffer(), 'FCT_E107')
})

test('a body under the cap is delivered intact', async () => {
  const client = createHttpClient({ transport: async () => chunkedResponse(2, 4), maxResponseBytes: 10 })
  const response = await client.get('https://api.x/small')
  assert.equal((await response.arrayBuffer()).byteLength, 8)
})

test('per-request maxResponseBytes overrides the client value', async () => {
  const client = createHttpClient({ transport: async () => chunkedResponse(4, 4), maxResponseBytes: 1_000 })
  const response = await client.get('https://api.x/stream', { maxResponseBytes: 10 })
  await rejectsWith(response.arrayBuffer(), 'FCT_E107')
})

const declaredLength = (length: number): HttpTransport => async () => new Response('ok', { status: 200, headers: { 'content-length': String(length) } })

test('untrusted requests default to a 10 MiB cap, trusted requests are unlimited', async () => {
  const untrusted = createHttpClient({ resolver: publicResolver, transport: declaredLength(10 * 1024 * 1024 + 1) })
  await rejectsWith(untrusted.userUrl('https://example.test/a'), 'FCT_E107')
  const trusted = createHttpClient({ transport: declaredLength(99_999_999_999) })
  assert.equal(await (await trusted.get('https://api.x/a')).text(), 'ok')
})

test('maxResponseBytes must be a positive safe integer at construction', () => {
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
    assert.throws(() => createHttpClient({ maxResponseBytes: value }), TypeError, String(value))
  }
})

function countingRetry(status: number, calls: { n: number }): HttpTransport {
  return async () => {
    calls.n += 1
    return new Response('busy', { status })
  }
}

test('POST with retries configured and a 503 is attempted once', async () => {
  const calls = { n: 0 }
  const client = createHttpClient({ transport: countingRetry(503, calls), retries: { count: 2, backoffMs: [1], on: [503] } })
  const response = await client.post('https://api.x/orders', { json: { a: 1 } })
  assert.equal(response.status, 503)
  assert.equal(calls.n, 1)
})

test('POST with an Idempotency-Key header is retried', async () => {
  const calls = { n: 0 }
  const transport: HttpTransport = async () => {
    calls.n += 1
    return calls.n < 3 ? new Response('busy', { status: 503 }) : new Response('ok', { status: 200 })
  }
  const client = createHttpClient({ transport, retries: { count: 2, backoffMs: [1], on: [503] } })
  const response = await client.post('https://api.x/orders', { json: {}, headers: { 'Idempotency-Key': 'k-1' } })
  assert.equal(response.status, 200)
  assert.equal(calls.n, 3)
})

test('POST is retried when retries.methods lists POST', async () => {
  const calls = { n: 0 }
  const transport: HttpTransport = async () => {
    calls.n += 1
    return calls.n < 2 ? new Response('busy', { status: 503 }) : new Response('ok', { status: 200 })
  }
  const client = createHttpClient({ transport, retries: { count: 2, backoffMs: [1], on: [503], methods: ['POST'] } })
  const response = await client.post('https://api.x/orders', { json: {} })
  assert.equal(response.status, 200)
  assert.equal(calls.n, 2)
})

test('an explicit retries.methods list replaces the default idempotent set', async () => {
  const calls = { n: 0 }
  const client = createHttpClient({ transport: countingRetry(503, calls), retries: { count: 2, backoffMs: [1], on: [503], methods: ['POST'] } })
  await client.get('https://api.x/items')
  assert.equal(calls.n, 1)
})

test('GET is still retried by default', async () => {
  const calls = { n: 0 }
  const transport: HttpTransport = async () => {
    calls.n += 1
    return calls.n < 3 ? new Response('busy', { status: 503 }) : new Response('ok', { status: 200 })
  }
  const client = createHttpClient({ transport, retries: { count: 2, backoffMs: [1], on: [503] } })
  const response = await client.get('https://api.x/items')
  assert.equal(response.status, 200)
  assert.equal(calls.n, 3)
})

test('POST network error with retries configured is not replayed', async () => {
  let calls = 0
  const client = createHttpClient({
    transport: async () => {
      calls += 1
      throw new TypeError('socket hang up')
    },
    retries: { count: 2, backoffMs: [1], on: [503] },
  })
  await rejectsWith(client.post('https://api.x/orders', { json: {} }), 'FCT_E107')
  assert.equal(calls, 1)
})
