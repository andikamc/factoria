import assert from 'node:assert/strict'
import { test, mock } from 'node:test'
import { FactoriaError, setTracePropagator } from '@factoria-js/core'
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

/** Fake clock: Date.now() moves only when the test advances it. */
function useFakeClock(): { advance(ms: number): void } {
  const timers = mock.timers
  timers.enable({ apis: ['Date'], now: 1_000_000 })
  return { advance: (ms) => timers.tick(ms) }
}

const fiveHundred: HttpTransport = async () => new Response('down', { status: 503 })

test('circuit opens after the failure threshold and fails fast with FCT_E148 without a network call', async (t) => {
  const clock = useFakeClock()
  t.after(() => mock.timers.reset())
  let calls = 0
  const transport: HttpTransport = async () => {
    calls += 1
    return new Response('down', { status: 500 })
  }
  const client = createHttpClient({ transport, circuitBreaker: { failureThreshold: 3, coolDownMs: 10_000 } })
  for (let i = 0; i < 3; i += 1) assert.equal((await client.get('https://api.x/a')).status, 500)
  assert.equal(client.circuitState('https://api.x'), 'open')
  assert.equal(calls, 3)

  const error = await rejectsWith(client.get('https://api.x/b'), 'FCT_E148')
  assert.equal(error.status, 503)
  assert.equal(error.meta.key, 'https://api.x')
  assert.equal(error.meta.retryAfterMs, 10_000)
  assert.equal(calls, 3, 'no request was sent while open')

  clock.advance(4_000)
  const later = await rejectsWith(client.get('https://api.x/d'), 'FCT_E148')
  assert.equal(later.meta.retryAfterMs, 6_000)
  assert.equal(calls, 3)
})

test('failures outside the sliding window do not open the circuit', async (t) => {
  const clock = useFakeClock()
  t.after(() => mock.timers.reset())
  const client = createHttpClient({ transport: fiveHundred, circuitBreaker: { failureThreshold: 2, windowMs: 1_000 } })
  await client.get('https://api.x/')
  clock.advance(1_500)
  await client.get('https://api.x/')
  assert.equal(client.circuitState('https://api.x'), 'closed')
})

test('half-open admits one trial: success closes the circuit, failure reopens it', async (t) => {
  const clock = useFakeClock()
  t.after(() => mock.timers.reset())
  let healthy = false
  let calls = 0
  const transport: HttpTransport = async () => {
    calls += 1
    return healthy ? new Response('ok') : new Response('down', { status: 503 })
  }
  const client = createHttpClient({ transport, circuitBreaker: { failureThreshold: 1, coolDownMs: 1_000 } })
  await client.get('https://api.x/')
  assert.equal(client.circuitState('https://api.x'), 'open')

  clock.advance(1_000)
  assert.equal(client.circuitState('https://api.x'), 'half-open')
  // The failing trial reopens the circuit.
  assert.equal((await client.get('https://api.x/trial')).status, 503)
  assert.equal(client.circuitState('https://api.x'), 'open')
  assert.equal(calls, 2)

  clock.advance(1_000)
  healthy = true
  assert.equal((await client.get('https://api.x/trial')).status, 200)
  assert.equal(client.circuitState('https://api.x'), 'closed')
  assert.deepEqual(client.circuitState(), { })
  assert.equal(calls, 3)
})

test('half-open refuses calls beyond halfOpenMaxCalls while a trial is in flight', async (t) => {
  const clock = useFakeClock()
  t.after(() => mock.timers.reset())
  let release: (() => void) | undefined
  let calls = 0
  const transport: HttpTransport = async () => {
    calls += 1
    if (calls === 1) return new Response('down', { status: 503 })
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return new Response('ok')
  }
  const client = createHttpClient({ transport, circuitBreaker: { failureThreshold: 1, coolDownMs: 1_000 } })
  await client.get('https://api.x/')
  clock.advance(1_000)
  const trial = client.get('https://api.x/trial')
  await rejectsWith(client.get('https://api.x/second'), 'FCT_E148')
  assert.equal(calls, 2)
  release?.()
  assert.equal((await trial).status, 200)
})

const badHostTransport: HttpTransport = async (request) => (request.url.startsWith('https://bad.test') ? new Response('x', { status: 500 }) : new Response('fine'))
const badPathTransport: HttpTransport = async (request) => (request.url.endsWith('/one') ? new Response('x', { status: 500 }) : new Response('fine'))

test('circuits are isolated per origin by default and per key when a key function is given', async () => {
  const client = createHttpClient({ transport: badHostTransport, circuitBreaker: { failureThreshold: 1 } })
  await client.get('https://bad.test/a')
  assert.equal(client.circuitState('https://bad.test'), 'open')
  assert.equal((await client.get('https://good.test/a')).status, 200)
  assert.equal(client.circuitState('https://good.test'), 'closed')

  const byPath = createHttpClient({ transport: badPathTransport, circuitBreaker: { failureThreshold: 1, key: (url) => new URL(url).pathname } })
  await byPath.get('https://bad.test/one')
  await rejectsWith(byPath.get('https://bad.test/one'), 'FCT_E148')
  assert.equal((await byPath.get('https://bad.test/two')).status, 200)
  assert.equal(byPath.circuitState('/one'), 'open')
})

test('4xx responses and refusals are not counted as failures', async () => {
  const client = createHttpClient({ transport: async () => new Response('nope', { status: 404 }), circuitBreaker: { failureThreshold: 1 } })
  for (let i = 0; i < 3; i += 1) assert.equal((await client.get('https://api.x/')).status, 404)
  assert.equal(client.circuitState('https://api.x'), 'closed')

  const refused = createHttpClient({ circuitBreaker: { failureThreshold: 1 } })
  refused.fake({}).preventStrayRequests()
  for (let i = 0; i < 3; i += 1) await rejectsWith(refused.get('https://unfaked.test/'), 'FCT_E106')
  assert.equal(refused.circuitState('https://unfaked.test'), 'closed')
})

test('isFailure overrides the default classification', async () => {
  const client = createHttpClient({
    transport: async () => new Response('busy', { status: 429 }),
    circuitBreaker: { failureThreshold: 2, isFailure: (outcome) => outcome instanceof Response && outcome.status === 429 },
  })
  await client.get('https://api.x/')
  await client.get('https://api.x/')
  assert.equal(client.circuitState('https://api.x'), 'open')
})

test('retries count as one logical call toward the breaker', async () => {
  let calls = 0
  const transport: HttpTransport = async () => {
    calls += 1
    return new Response('busy', { status: 503 })
  }
  const client = createHttpClient({
    transport,
    retries: { count: 2, backoffMs: [1], on: [503] },
    circuitBreaker: { failureThreshold: 2 },
  })
  await client.get('https://api.x/')
  assert.equal(calls, 3)
  assert.equal(client.circuitState('https://api.x'), 'closed', 'one logical failure is below the threshold of 2')
  await client.get('https://api.x/')
  assert.equal(client.circuitState('https://api.x'), 'open')
  assert.equal(calls, 6)
})

test('without a circuitBreaker option nothing changes: no refusals and an empty state map', async () => {
  const client = createHttpClient({ transport: fiveHundred })
  for (let i = 0; i < 10; i += 1) assert.equal((await client.get('https://api.x/')).status, 503)
  assert.equal(client.circuitState('https://api.x'), 'closed')
  assert.deepEqual(client.circuitState(), {})
})

test('trace headers from traceCarrier() are sent, do not overwrite caller headers, and are suppressed when untrusted', async (t) => {
  setTracePropagator({ inject: () => ({ traceparent: '00-abc-def-01', tracestate: 'vendor=1' }), run: (_carrier, fn) => fn() })
  t.after(() => setTracePropagator(undefined))
  const seen: Array<Record<string, string>> = []
  const transport: HttpTransport = async (request) => {
    seen.push(Object.fromEntries(request.headers.entries()))
    return new Response('ok')
  }
  const client = createHttpClient({ transport, resolver: publicResolver })
  await client.get('https://api.x/')
  assert.equal(seen[0]?.traceparent, '00-abc-def-01')
  assert.equal(seen[0]?.tracestate, 'vendor=1')

  await client.get('https://api.x/', { headers: { traceparent: 'caller-set' } })
  assert.equal(seen[1]?.traceparent, 'caller-set')
  assert.equal(seen[1]?.tracestate, 'vendor=1')

  await client.userUrl('https://example.test/')
  assert.equal(seen[2]?.traceparent, undefined, 'untrusted URLs get no trace headers by default')

  const opted = createHttpClient({ transport, resolver: publicResolver, propagateTrace: true })
  await opted.userUrl('https://example.test/')
  assert.equal(seen[3]?.traceparent, '00-abc-def-01')

  const off = createHttpClient({ transport, propagateTrace: false })
  await off.get('https://api.x/')
  assert.equal(seen[4]?.traceparent, undefined)
})

test('without an installed propagator no trace headers are added', async () => {
  setTracePropagator(undefined)
  const seen: Array<string | null> = []
  const client = createHttpClient({
    transport: async (request) => {
      seen.push(request.headers.get('traceparent'))
      return new Response('ok')
    },
  })
  await client.get('https://api.x/')
  assert.deepEqual(seen, [null])
})
