import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { createPropagator, currentSpan } from '../src/context.ts'
import { OtlpTraceExporter, encodeTraces, retryDelay } from '../src/exporter.ts'
import { errorType } from '../src/instrument.ts'
import type { Span } from '../src/instrument.ts'
import { Counter, Gauge, Histogram, Registry, createMetrics } from '../src/metrics.ts'
import { tokenMatches } from '../src/plugin.ts'
import { formatTraceparent, newSpanId, newTraceId, parseTraceparent } from '../src/traceparent.ts'

const VALID = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'

function sampleSpan(overrides: Partial<Span> = {}): Span {
  return {
    traceId: newTraceId(),
    spanId: newSpanId(),
    parentSpanId: undefined,
    sampled: true,
    kind: 'server',
    name: 'GET /users/:id',
    startUnixNs: 1_000_000_000n,
    startedAt: 0,
    durationMs: 2,
    attributes: { 'http.request.method': 'GET' },
    error: undefined,
    ...overrides,
  }
}

describe('traceparent', () => {
  it('parses a valid header and keeps the sampled flag', () => {
    const parsed = parseTraceparent(VALID, 'vendor=1')
    assert.deepEqual(parsed, {
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      sampled: true,
      tracestate: 'vendor=1',
    })
    assert.equal(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00')?.sampled, false)
  })

  it('ignores malformed, all-zero and version ff headers', () => {
    const bad = [
      undefined,
      '',
      'garbage',
      '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
      'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra',
    ]
    for (const value of bad) assert.equal(parseTraceparent(value), undefined, `accepted ${String(value)}`)
  })

  it('drops an oversized tracestate but keeps the trace', () => {
    const parsed = parseTraceparent(VALID, 'a'.repeat(513))
    assert.ok(parsed)
    assert.equal(parsed.tracestate, undefined)
  })

  it('formats a span context back into a header', () => {
    assert.equal(formatTraceparent({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', sampled: true }), VALID)
  })
})

describe('propagator', () => {
  it('injects the active span and reads it back as the remote parent', () => {
    const propagator = createPropagator()
    assert.equal(propagator.inject(), undefined)
    const parent = parseTraceparent(VALID, 'v=1')
    assert.ok(parent)
    currentSpan.run(parent, () => {
      assert.deepEqual(propagator.inject(), { traceparent: VALID, tracestate: 'v=1' })
    })
    const seen = propagator.run({ traceparent: VALID }, () => currentSpan.getStore())
    assert.equal(seen?.traceId, parent.traceId)
    assert.equal(seen?.spanId, parent.spanId)
  })

  it('runs fn without a parent when the carrier is malformed', () => {
    const propagator = createPropagator()
    assert.equal(propagator.run({ traceparent: 'nope' }, () => currentSpan.getStore()), undefined)
  })
})

describe('errors and ids', () => {
  it('records the error code or class name, never the message', () => {
    assert.equal(errorType(Object.assign(new Error('secret detail'), { code: 'FCT_E040' })), 'FCT_E040')
    assert.equal(errorType(new RangeError('secret detail')), 'RangeError')
    assert.equal(errorType('text'), 'Error')
  })

  it('generates 16-byte trace ids and 8-byte span ids', () => {
    assert.match(newTraceId(), /^[0-9a-f]{32}$/)
    assert.match(newSpanId(), /^[0-9a-f]{16}$/)
  })
})

describe('OTLP encoding', () => {
  it('encodes parent, status and attributes in the OTLP/JSON shape', () => {
    const child = sampleSpan({ parentSpanId: '00f067aa0ba902b7', error: 'FCT_E001', attributes: { 'http.response.status_code': 500, ok: true } })
    const body = JSON.parse(encodeTraces([child], 'billing', { 'deployment.environment': 'test' })) as {
      resourceSpans: [{ resource: { attributes: { key: string }[] }; scopeSpans: [{ spans: Record<string, unknown>[] }] }]
    }
    const span = body.resourceSpans[0].scopeSpans[0].spans[0] as Record<string, unknown>
    assert.equal(span.parentSpanId, '00f067aa0ba902b7')
    assert.equal(span.kind, 2)
    assert.deepEqual(span.status, { code: 2, message: 'FCT_E001' })
    assert.deepEqual(span.attributes, [
      { key: 'http.response.status_code', value: { intValue: '500' } },
      { key: 'ok', value: { boolValue: true } },
    ])
    assert.equal(span.startTimeUnixNano, '1000000000')
    assert.equal(span.endTimeUnixNano, '1002000000')
  })

  it('omits parentSpanId for a root span', () => {
    const body = JSON.parse(encodeTraces([sampleSpan()], 'billing', {})) as { resourceSpans: [{ scopeSpans: [{ spans: Record<string, unknown>[] }] }] }
    assert.equal('parentSpanId' in body.resourceSpans[0].scopeSpans[0].spans[0]!, false)
  })
})

describe('retry delays', () => {
  it('honours Retry-After seconds and caps the wait', () => {
    assert.equal(retryDelay('2', 1), 2000)
    assert.equal(retryDelay('9999', 1), 30_000)
    assert.equal(retryDelay(null, 1), 500)
  })
})

describe('metrics text format', () => {
  it('renders counters, gauges and histograms with +Inf, _sum and _count', () => {
    const registry = new Registry()
    const counter = registry.add(new Counter('jobs_total', 'Jobs.', ['outcome']))
    const gauge = registry.add(new Gauge('inflight', 'In flight.'))
    const metrics = createMetrics(registry)
    counter.inc({ outcome: 'ok' }, 2)
    gauge.inc({})
    metrics.httpDuration.observe({ method: 'GET', route: '/users/:id', status_code: '200' }, 0.02)
    metrics.httpDuration.observe({ method: 'GET', route: '/users/:id', status_code: '200' }, 3)
    const text = registry.render()
    assert.match(text, /^# HELP jobs_total Jobs\.$/m)
    assert.match(text, /^# TYPE jobs_total counter$/m)
    assert.match(text, /^jobs_total\{outcome="ok"\} 2$/m)
    assert.match(text, /^inflight 1$/m)
    assert.match(text, /^# TYPE http_server_request_duration_seconds histogram$/m)
    assert.match(text, /^http_server_request_duration_seconds_bucket\{method="GET",route="\/users\/:id",status_code="200",le="0.025"\} 1$/m)
    assert.match(text, /^http_server_request_duration_seconds_bucket\{method="GET",route="\/users\/:id",status_code="200",le="\+Inf"\} 2$/m)
    assert.match(text, /^http_server_request_duration_seconds_sum\{method="GET",route="\/users\/:id",status_code="200"\} 3.02$/m)
    assert.match(text, /^http_server_request_duration_seconds_count\{method="GET",route="\/users\/:id",status_code="200"\} 2$/m)
    assert.ok(text.endsWith('\n'))
  })

  it('escapes label values', () => {
    const registry = new Registry()
    const counter = registry.add(new Counter('c', 'C.', ['v']))
    counter.inc({ v: 'a"b\\c\nd' })
    assert.match(registry.render(), /^c\{v="a\\"b\\\\c\\nd"\} 1$/m)
  })

  it('exposes histogram families by name', () => {
    assert.ok(new Histogram('h', 'H.', [], [1]).render().includes('# TYPE h histogram'))
  })
})

describe('metrics token', () => {
  it('accepts only the exact token', () => {
    assert.equal(tokenMatches('secret', 'secret'), true)
    assert.equal(tokenMatches('secreT', 'secret'), false)
    assert.equal(tokenMatches('sec', 'secret'), false)
    assert.equal(tokenMatches(undefined, 'secret'), false)
  })
})

/** Starts a node:http collector that answers the given statuses in order, recording each body. */
async function collector(statuses: number[]) {
  const received: { body: string; headers: Record<string, string | string[] | undefined> }[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      received.push({ body, headers: request.headers })
      const status = statuses.shift() ?? 200
      response.writeHead(status, status === 503 ? { 'retry-after': '0' } : {})
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, received, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

describe('OTLP exporter against a fake collector', () => {
  it('posts spans to /v1/traces and retries once on 503', async () => {
    const fake = await collector([503, 200])
    const logs: string[] = []
    const exporter = new OtlpTraceExporter(
      { endpoint: fake.url, headers: { authorization: 'k' } },
      'billing',
      {},
      (url, init) => fetch(url, { method: 'POST', headers: init.headers, body: init.body, signal: init.signal }),
      (message) => logs.push(message),
    )
    exporter.add(sampleSpan({ name: 'GET /ping' }))
    await exporter.shutdown()
    await fake.close()
    assert.equal(fake.received.length, 2)
    assert.equal(fake.received[0]?.headers.authorization, 'k')
    assert.match(JSON.stringify(fake.received[1]?.body), /GET \/ping/)
    assert.deepEqual(logs, [])
  })

  it('flushes queued spans on shutdown and logs FCT_E166 once when the collector keeps failing', async () => {
    const fake = await collector([500, 500])
    const logs: string[] = []
    const exporter = new OtlpTraceExporter(
      { endpoint: fake.url },
      'billing',
      {},
      (url, init) => fetch(url, { method: 'POST', headers: init.headers, body: init.body, signal: init.signal }),
      (message) => logs.push(message),
    )
    exporter.add(sampleSpan())
    exporter.add(sampleSpan())
    await exporter.shutdown()
    await fake.close()
    assert.equal(fake.received.length, 1)
    assert.equal(logs.length, 1)
    assert.match(logs[0]!, /FCT_E166/)
  })

  it('sends every span exactly once: an early flush at 512 means nothing is dropped', async () => {
    const fake = await collector([200, 200, 200, 200, 200])
    const exporter = new OtlpTraceExporter({ endpoint: fake.url }, 'billing', {}, (url, init) => fetch(url, { method: 'POST', headers: init.headers, body: init.body, signal: init.signal }), () => {})
    for (let index = 0; index < 2049; index += 1) exporter.add(sampleSpan({ name: `span-${index}` }))
    await exporter.shutdown()
    await fake.close()
    const sent = fake.received.flatMap((request) => JSON.parse(request.body).resourceSpans[0].scopeSpans[0].spans as { name: string }[])
    assert.equal(sent.length, 2049)
    assert.equal(new Set(sent.map((span) => span.name)).size, 2049)
  })
})
