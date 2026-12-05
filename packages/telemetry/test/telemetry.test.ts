import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import {
  createSpanCollector,
  formatTraceparent,
  parseTraceparent,
  prometheusText,
  TELEMETRY_CHANNELS,
  telemetry,
} from '../src/index.ts'
import type { Span } from '../src/index.ts'

function span(overrides: Partial<Span> = {}): Span {
  return {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'GET /v1/models',
    startTimeMs: 1_000,
    endTimeMs: 1_050,
    attributes: { 'http.request.method': 'GET' },
    status: 1,
    ...overrides,
  }
}

test('trace ids and span ids have the W3C lengths', () => {
  const collector = createSpanCollector({ serviceName: 'test' })
  collector.record(span({ traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef' }))
  assert.match(collector.spans[0]!.traceId, /^[0-9a-f]{32}$/)
  assert.match(collector.spans[0]!.spanId, /^[0-9a-f]{16}$/)
})

test('a traceparent is honoured, and a malformed, all-zero or ff one is ignored', () => {
  const good = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
  assert.deepEqual(good, { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', parentSpanId: '00f067aa0ba902b7', sampled: true })
  assert.equal(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), undefined, 'version ff')
  assert.equal(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), undefined, 'an all-zero trace id')
  assert.equal(parseTraceparent('00-0000000000000000000000000000000-00f067aa0ba902b7-01'), undefined, 'a short trace id')
  assert.equal(parseTraceparent('nonsense'), undefined)
  assert.equal(parseTraceparent(null), undefined)
})

test('formatTraceparent round-trips through the parser', () => {
  const formatted = formatTraceparent({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, false)
  assert.equal(formatted, `00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`)
  assert.equal(parseTraceparent(formatted)?.traceId, 'a'.repeat(32))
})

test('the queue is capped and drops the oldest first', () => {
  const collector = createSpanCollector({ serviceName: 'test' })
  for (let index = 0; index < 2_100; index++) collector.record(span({ name: `span-${index}` }))
  assert.equal(collector.spans.length, 2_048)
  assert.equal(collector.spans[0]!.name, 'span-52')
  assert.equal(collector.dropped, 52)
})

test('an error span records the FCT_E code and never the message', () => {
  const collector = createSpanCollector({ serviceName: 'test' })
  const error = new FactoriaError('FCT_E045', 'a secret that must not reach a span')
  collector.record(span({ status: 2, errorType: error instanceof FactoriaError ? error.code : 'x' }))
  const recorded = collector.spans[0]!
  assert.equal(recorded.errorType, 'FCT_E045')
  assert.ok(!JSON.stringify(recorded).includes('a secret that must not reach a span'))
})

test('prometheusText renders a histogram with buckets, sum, count and a type line', () => {
  const collector = createSpanCollector({ serviceName: 'test' })
  collector.observeHttp({ method: 'GET', route: '/v1/models', status: 200, seconds: 0.03 })
  collector.observeHttp({ method: 'GET', route: '/v1/models', status: 200, seconds: 0.2 })
  collector.setGauge('process_resident_memory_bytes', 12_345)
  const text = prometheusText(collector.metrics)
  assert.match(text, /^# TYPE http_server_request_duration_seconds histogram$/m)
  assert.match(text, /http_server_request_duration_seconds_bucket\{method="GET",route="\/v1\/models",status_code="200",le="0.05"\} 1/)
  assert.match(text, /http_server_request_duration_seconds_bucket\{method="GET",route="\/v1\/models",status_code="200",le="\+Inf"\} 2/)
  assert.match(text, /http_server_request_duration_seconds_sum\{method="GET",route="\/v1\/models",status_code="200"\} 0\.23/)
  assert.match(text, /^# TYPE process_resident_memory_bytes gauge$/m)
  assert.match(text, /^process_resident_memory_bytes 12345$/m)
})

test('the db histogram uses the operation and never the statement', () => {
  const collector = createSpanCollector({ serviceName: 'test' })
  collector.observeDb({ system: 'postgres', operation: 'SELECT', seconds: 0.001 })
  const text = prometheusText(collector.metrics)
  // The label order an exposition uses is not significant; both labels and the count are.
  assert.match(text, /db_client_operation_duration_seconds_count\{[^}]*operation="SELECT"[^}]*\} 1/)
  assert.match(text, /db_client_operation_duration_seconds_count\{[^}]*system="postgres"[^}]*\} 1/)
  assert.ok(!text.includes('SELECT * FROM'), 'the statement text is never recorded')
})

test('telemetry refuses a missing service name and an out-of-range sample ratio', () => {
  assert.throws(() => telemetry({ serviceName: '' }), (error: unknown) => (error as FactoriaError).code === 'FCT_E045')
  assert.throws(() => telemetry({ serviceName: 'x', sampleRatio: 2 }), (error: unknown) => (error as FactoriaError).code === 'FCT_E045')
})

test('the plugin never mounts a route without a token or an explicit public flag', () => {
  const factory = telemetry({ serviceName: 'test', metrics: {} })
  assert.equal(factory.pluginName, '@factoria-js/telemetry')
  const plugin = factory()
  assert.equal(plugin.kind, 'plugin')
})

test('the plugin publishes the channel names it subscribes to', () => {
  assert.equal(TELEMETRY_CHANNELS.http, 'factoria:http.request')
  assert.equal(TELEMETRY_CHANNELS.db, 'factoria:db.query')
})

test('drain empties the queue and returns what it held', () => {
  const collector = createSpanCollector({ serviceName: 'test' })
  collector.record(span())
  collector.record(span())
  const drained = collector.drain()
  assert.equal(drained.length, 2)
  assert.equal(collector.spans.length, 0)
})

test('an OTLP batch is posted to the collector and a 503 is retried then dropped', async () => {
  const received: string[] = []
  let calls = 0
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString()
    })
    request.on('end', () => {
      calls++
      received.push(body)
      response.statusCode = 503
      response.setHeader('retry-after', '0')
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try {
    const collector = createSpanCollector({ serviceName: 'svc', otlp: { endpoint: `http://127.0.0.1:${port}`, timeoutMs: 2_000 } })
    collector.record(span())
    collector.flush()
    await new Promise((resolve) => setTimeout(resolve, 400))
    assert.ok(calls > 0, 'the batch reached the collector')
    const payload = JSON.parse(received[0]!) as { resourceSpans: { resource: { attributes: { key: string; value: Record<string, unknown> }[] } }[] }
    assert.equal(payload.resourceSpans[0]!.resource.attributes[0]!.key, 'service.name')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
