import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createHttpClient, isForbiddenAddress } from '../src/index.ts'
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

test('address classifier refuses loopback, private, link-local and mapped forms', () => {
  const forbidden = [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '100.127.255.255',
    '169.254.169.254', '0.0.0.0', '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '64:ff9b::a00:1',
  ]
  for (const address of forbidden) assert.equal(isForbiddenAddress(address), true, address)
  const allowed = ['93.184.216.34', '8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.0.1', '2606:4700:4700::1111']
  for (const address of allowed) assert.equal(isForbiddenAddress(address), false, address)
})

test('IPv4-translated IPv6 addresses (::ffff:0:0/96) are classified by the IPv4 they embed', () => {
  for (const address of ['::ffff:0:7f00:1', '::ffff:0:a9fe:a9fe', '::ffff:0:a00:1']) assert.equal(isForbiddenAddress(address), true, address)
  assert.equal(isForbiddenAddress('::ffff:0:5db8:d822'), false, 'public 93.184.216.34 stays allowed')
})

test('the RFC 8215 local-use NAT64 prefix 64:ff9b:1::/48 is classified by the IPv4 in its last 32 bits', () => {
  for (const address of ['64:ff9b:1::a9fe:a9fe', '64:ff9b:1::7f00:1', '64:ff9b:1::a00:1']) assert.equal(isForbiddenAddress(address), true, address)
  assert.equal(isForbiddenAddress('64:ff9b:1::5db8:d822'), false, 'public 93.184.216.34 stays allowed')
})

test('a user URL pointing at the metadata service is refused', async () => {
  const client = createHttpClient({ resolver: publicResolver })
  const error = await rejectsWith(client.userUrl('http://169.254.169.254/latest/meta-data/'), 'FCT_E106')
  assert.equal(error.status, 502)
  await rejectsWith(client.get('http://169.254.169.254/', { untrusted: true }), 'FCT_E106')
})

test('untrusted mode refuses other schemes, credentials and hosts resolving to private addresses', async () => {
  const client = createHttpClient({ resolver: async (host) => (host === 'mixed.test' ? [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] : [{ address: '192.168.0.9', family: 4 }]) })
  await rejectsWith(client.userUrl('file:///etc/passwd'), 'FCT_E106')
  await rejectsWith(client.userUrl('ftp://example.test/x'), 'FCT_E106')
  await rejectsWith(client.userUrl('http://user:pass@example.test/'), 'FCT_E106')
  await rejectsWith(client.userUrl('http://internal.test/'), 'FCT_E106')
  await rejectsWith(client.userUrl('http://mixed.test/'), 'FCT_E106')
  await rejectsWith(client.userUrl('http://[::1]:8080/'), 'FCT_E106')
  await rejectsWith(client.userUrl('http://[::ffff:127.0.0.1]/'), 'FCT_E106')
  await rejectsWith(client.userUrl('http://0.0.0.0/'), 'FCT_E106')
})

test('untrusted requests connect to the vetted address', async () => {
  let pinnedTo: ResolvedAddress | undefined
  const transport: HttpTransport = async (_request, pinned) => {
    pinnedTo = pinned
    return new Response('ok')
  }
  const client = createHttpClient({ resolver: publicResolver, transport })
  const response = await client.userUrl('https://example.test/path')
  assert.equal(await response.text(), 'ok')
  assert.deepEqual(pinnedTo, { address: '93.184.216.34', family: 4 })
})

test('a redirect to a private address is refused on that hop', async () => {
  const seen: string[] = []
  const transport: HttpTransport = async (request) => {
    seen.push(request.url)
    return new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/admin' } })
  }
  const client = createHttpClient({ resolver: publicResolver, transport })
  await rejectsWith(client.userUrl('https://example.test/start'), 'FCT_E106')
  assert.deepEqual(seen, ['https://example.test/start'])
})

test('a redirect to the metadata hostname-free literal is refused, a public redirect is followed', async () => {
  const seen: string[] = []
  const transport: HttpTransport = async (request) => {
    seen.push(request.url)
    if (request.url === 'https://example.test/a') return new Response(null, { status: 301, headers: { location: '/b' } })
    if (request.url === 'https://example.test/b') return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })
    return new Response('leak')
  }
  const client = createHttpClient({ resolver: publicResolver, transport })
  await rejectsWith(client.userUrl('https://example.test/a'), 'FCT_E106')
  assert.deepEqual(seen, ['https://example.test/a', 'https://example.test/b'])
})

test('credentials are dropped when a redirect leaves the origin', async () => {
  const headersSeen: Array<string | null> = []
  const transport: HttpTransport = async (request) => {
    headersSeen.push(request.headers.get('authorization'))
    if (request.url === 'https://example.test/a') return new Response(null, { status: 302, headers: { location: 'https://other.test/b' } })
    return new Response('done')
  }
  const client = createHttpClient({ resolver: publicResolver, transport })
  const response = await client.userUrl('https://example.test/a', { headers: { authorization: 'Bearer secret' } })
  assert.equal(await response.text(), 'done')
  assert.deepEqual(headersSeen, ['Bearer secret', null])
})

const loopingTransport: HttpTransport = async () => new Response(null, { status: 302, headers: { location: 'https://example.test/loop' } })

test('redirect loops stop at maxRedirects', async () => {
  const client = createHttpClient({ resolver: publicResolver, transport: loopingTransport, maxRedirects: 3 })
  await rejectsWith(client.userUrl('https://example.test/loop'), 'FCT_E107')
})

test('fakes answer without the network and stray requests fail with FCT_E106', async () => {
  const client = createHttpClient()
  client.fake({
    'https://api.x/users/*': { json: { id: 7 } },
    'https://api.x/health': { status: 204 },
    'https://api.x/echo': (request) => new Response(request.method),
  }).preventStrayRequests()

  assert.deepEqual(await client.json('https://api.x/users/7'), { id: 7 })
  assert.equal((await client.get('https://api.x/health')).status, 204)
  assert.equal(await (await client.post('https://api.x/echo')).text(), 'POST')
  const error = await rejectsWith(client.get('https://unfaked.example/data'), 'FCT_E106')
  assert.match(error.message, /not faked/)
  assert.equal(client.recorded().filter((entry) => entry.faked).length, 3)
  assert.equal(client.recorded().some((entry) => entry.url.startsWith('https://unfaked')), false)

  client.allowStrayRequests()
  const fallthrough = createHttpClient({ transport: async () => new Response('real') }).fake({ 'https://api.x/*': { body: 'fake' } })
  assert.equal(await (await fallthrough.get('https://elsewhere.test/')).text(), 'real')
})

test('retries on configured statuses with backoff and gives up with FCT_E107', async () => {
  let calls = 0
  const flaky: HttpTransport = async () => {
    calls += 1
    return new Response(calls < 3 ? 'busy' : 'fine', { status: calls < 3 ? 503 : 200 })
  }
  const client = createHttpClient({ transport: flaky, retries: { count: 3, backoffMs: [1, 1], on: [503] } })
  const response = await client.get('https://api.x/')
  assert.equal(await response.text(), 'fine')
  assert.equal(calls, 3)

  const failing = createHttpClient({
    transport: async () => {
      throw new TypeError('connect ECONNREFUSED')
    },
    retries: { count: 1, backoffMs: [1], on: [] },
  })
  await rejectsWith(failing.get('https://api.x/'), 'FCT_E107')
})

test('concurrency limit caps simultaneous requests', async () => {
  let active = 0
  let peak = 0
  const release: Array<() => void> = []
  const transport: HttpTransport = async () => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise<void>((resolve) => release.push(resolve))
    active -= 1
    return new Response('x')
  }
  const client = createHttpClient({ transport, concurrency: 2 })
  const all = Array.from({ length: 5 }, () => client.get('https://api.x/'))
  // Drain: each release lets the next queued request start, until every request has finished.
  const state = { finished: false }
  const done = Promise.all(all).then(() => {
    state.finished = true
  })
  while (!state.finished) {
    release.shift()?.()
    await new Promise((resolve) => setImmediate(resolve))
  }
  await done
  assert.equal(peak, 2)
  assert.equal(active, 0)
})

test('the node transport talks to a real server: JSON helpers, base url, query, timeout', async () => {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      if (request.url === '/api/slow') return // never answers
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString('utf8') }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as AddressInfo
    // A generous default: under a loaded parallel run a 150 ms budget also timed out the request that
    // must succeed. The timeout itself is asserted on the slow route with its own short budget.
    const client = createHttpClient({ baseUrl: `http://127.0.0.1:${port}/api`, timeoutMs: 10_000 })
    const body = await client.json<{ method: string; url: string; body: string }>('/items', { method: 'POST', json: { a: 1 }, query: { page: 2 } })
    assert.deepEqual(body, { method: 'POST', url: '/api/items?page=2', body: '{"a":1}' })
    await rejectsWith(client.get('/slow', { timeoutMs: 150, retries: { count: 0 } }), 'FCT_E107')
    // The same loopback server is refused as soon as the URL is user supplied.
    await rejectsWith(client.userUrl(`http://127.0.0.1:${port}/api/items`), 'FCT_E106')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('allowedHosts enforces exact and wildcard hosts on initial URL and redirects', async () => {
  const seen: string[] = []
  const transport: HttpTransport = async (request) => {
    seen.push(request.url)
    if (request.url === 'https://api.example.com/start') {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/file' } })
    }
    if (request.url === 'https://api.example.com/leak') {
      return new Response(null, { status: 302, headers: { location: 'https://evil.test/steal' } })
    }
    return new Response('ok')
  }
  const client = createHttpClient({ transport, allowedHosts: ['exact.test', '*.example.com'] })

  assert.equal(await (await client.get('https://exact.test/ok')).text(), 'ok')
  assert.equal(await (await client.get('https://api.example.com/start')).text(), 'ok')
  assert.deepEqual(seen, ['https://exact.test/ok', 'https://api.example.com/start', 'https://cdn.example.com/file'])

  await rejectsWith(client.get('https://example.com/bare'), 'FCT_E106')
  await rejectsWith(client.get('https://evil-example.com/lookalike'), 'FCT_E106')
  await rejectsWith(client.get('https://api.example.com/leak'), 'FCT_E106')
  assert.equal(seen.includes('https://evil.test/steal'), false, 'disallowed redirect target was never contacted')

  // Request-level allowedHosts overrides the client-level list.
  assert.equal(await (await client.get('https://override.test/ok', { allowedHosts: ['override.test'] })).text(), 'ok')
  await rejectsWith(client.get('https://exact.test/no', { allowedHosts: ['override.test'] }), 'FCT_E106')
})

test('aborting during retry backoff ends the sleep immediately', async () => {
  let calls = 0
  const client = createHttpClient({
    transport: async () => {
      calls += 1
      return new Response('busy', { status: 503 })
    },
    retries: { count: 3, backoffMs: [30_000], on: [503] },
  })
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort(new DOMException('Stopped by caller', 'AbortError')), 25)
  await assert.rejects(client.get('https://api.x/', { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(calls, 1)
  assert.ok(Date.now() - started < 1_000, 'backoff sleep ended promptly on abort')
})

test('secret-safe errors strip query strings and userinfo (?sig=...); recorded() keeps the full URL', async () => {
  const sasUrl = 'https://acct.blob.example/container/report.csv?sv=2025&sig=TOPSECRET_SIG_123'
  const sasWithCreds = 'https://sasuser:sassecret@acct.blob.example/container/report.csv?sv=2025&sig=TOPSECRET_SIG_123'
  const expectedSafe = 'https://acct.blob.example/container/report.csv'

  const client = createHttpClient({
    transport: async () => new Response('ok', { status: 200 }),
    resolver: async () => [{ address: '10.0.0.5', family: 4 }],
  })
  client.fake({ 'https://acct.blob.example/*': { status: 200 } })
  await client.get(sasUrl)
  assert.equal(client.recorded()[0]?.url, sasUrl)

  client.preventStrayRequests()
  const strayErr = await rejectsWith(client.get('https://other.example/path?sig=SECRET'), 'FCT_E106')
  assert.equal(strayErr.meta.url, 'https://other.example/path')
  assert.equal(strayErr.message.includes('SECRET'), false)

  const ssrfErr = await rejectsWith(client.userUrl(sasWithCreds), 'FCT_E106')
  assert.equal(ssrfErr.meta.url, expectedSafe)

  const invalidErr = await rejectsWith(client.get('https://sasuser:sassecret@bad host/path?sig=SECRET'), 'FCT_E106')
  assert.equal(invalidErr.meta.url, 'https://bad host/path')

  const failingClient = createHttpClient({
    transport: async () => {
      throw new TypeError('network down')
    },
    retries: { count: 0 },
  })
  const netErr = await rejectsWith(failingClient.get(sasWithCreds), 'FCT_E107')
  assert.equal(netErr.meta.url, expectedSafe)

  const statusClient = createHttpClient({ transport: async () => new Response('nope', { status: 403 }) })
  const jsonErr = await rejectsWith(statusClient.json(sasUrl), 'FCT_E107')
  assert.equal(jsonErr.meta.url, expectedSafe)
})

test('recorded() keeps the query string so tests can assert query parameters', async () => {
  const client = createHttpClient({ transport: async () => new Response('ok', { status: 200 }) })
  client.fake({ 'https://api.x/*': { status: 200 } })
  await client.get('https://api.x/items?a=1')
  assert.equal(client.recorded()[0]?.url, 'https://api.x/items?a=1')
})

test('429 retries are off by default and honour Retry-After capped by backoff max when enabled', async () => {
  let defaultCalls = 0
  const defaultClient = createHttpClient({
    transport: async () => {
      defaultCalls += 1
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } })
    },
    retries: { count: 2, backoffMs: [1] },
  })
  const notRetried = await defaultClient.get('https://api.x/')
  assert.equal(notRetried.status, 429)
  assert.equal(defaultCalls, 1)

  // Retry-After in seconds (1s) is capped by max(backoffMs) = 50ms, and takes >= ~40ms (not 1ms).
  let secCalls = 0
  const secClient = createHttpClient({
    transport: async () => {
      secCalls += 1
      if (secCalls === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } })
      return new Response('ok', { status: 200 })
    },
    retries: { count: 2, backoffMs: [1, 50], on: [429] },
  })
  const secStart = Date.now()
  const secRes = await secClient.get('https://api.x/')
  const secElapsed = Date.now() - secStart
  assert.equal(secRes.status, 200)
  assert.equal(secCalls, 2)
  assert.ok(secElapsed >= 35 && secElapsed < 500, `expected capped ~50ms delay, got ${secElapsed}ms`)

  // Retry-After as HTTP-date (future date capped by max(backoffMs) = 40ms; past date waits 0ms).
  let dateCalls = 0
  const dateClient = createHttpClient({
    transport: async () => {
      dateCalls += 1
      if (dateCalls === 1) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': new Date(Date.now() + 60_000).toUTCString() } })
      }
      if (dateCalls === 2) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' } })
      }
      return new Response('ok', { status: 200 })
    },
    retries: { count: 3, backoffMs: [5, 40], on: [429] },
  })
  const dateStart = Date.now()
  const dateRes = await dateClient.get('https://api.x/')
  const dateElapsed = Date.now() - dateStart
  assert.equal(dateRes.status, 200)
  assert.equal(dateCalls, 3)
  assert.ok(dateElapsed >= 25 && dateElapsed < 500, `expected capped HTTP-date delay, got ${dateElapsed}ms`)
})
