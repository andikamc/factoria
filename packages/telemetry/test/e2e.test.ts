import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { createApp, traceAsync, traceCarrier, TRACING_CHANNELS } from '@factoria-js/core'
import type { Application } from '@factoria-js/core'
import { createHttpKernel, createRouter, http } from '@factoria-js/http'
import type { HttpKernel, Router } from '@factoria-js/http'
import { telemetry } from '../src/index.ts'

const PARENT_TRACE = '4bf92f3577b34da6a3ce929d0e0e4736'
const PARENT_SPAN = '00f067aa0ba902b7'
const VALID = `00-${PARENT_TRACE}-${PARENT_SPAN}-01`
const TOKEN = 'test-metrics-token'

interface ExportedSpan {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly name: string
  readonly kind: number
  readonly attributes: { key: string; value: Record<string, unknown> }[]
  readonly status: { code: number }
}

/** A node:http OTLP collector that records every span of every batch it receives. */
async function fakeCollector() {
  const spans: ExportedSpan[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString()))
    request.on('end', () => {
      const parsed = JSON.parse(body) as { resourceSpans: { scopeSpans: { spans: ExportedSpan[] }[] }[] }
      for (const resource of parsed.resourceSpans) for (const scope of resource.scopeSpans) spans.push(...scope.spans)
      response.writeHead(200)
      response.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, spans, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

/** The OTLP attribute value of `key` on a span, as a plain JS value. */
function attr(span: ExportedSpan, key: string): unknown {
  const pair = span.attributes.find((entry) => entry.key === key)
  if (pair === undefined) return undefined
  const value = pair.value
  if ('stringValue' in value) return value.stringValue
  if ('intValue' in value) return Number(value.intValue)
  return value.boolValue
}

/** Boots an app with the http and telemetry plugins and mounts the given routes. */
async function bootApp(collectorUrl: string, register: (router: Router) => void, metrics: { token?: string; public?: boolean } | undefined) {
  const app: Application = createApp({
    name: 'telemetry-e2e',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [
      http(),
      telemetry({ serviceName: 'e2e', otlp: { endpoint: collectorUrl, timeoutMs: 2000 }, ...(metrics === undefined ? {} : { metrics }) }),
    ],
  })
  await app.run()
  const router = createRouter()
  register(router)
  app.container.instance('http.router', router)
  const kernel: HttpKernel = await createHttpKernel(app)
  return { app, kernel }
}

/** Routes used by the span tests: a handler with a child db span that also reads the carrier. */
function spanRoutes(carried: { traceparent?: string | undefined }) {
  return (router: Router) => {
    router.get('/users/:id', async ({ params }) => {
      await traceAsync(TRACING_CHANNELS.dbQuery, { sql: 'SELECT * FROM users WHERE id = ?', dialect: 'sqlite', bindings: [params.id] }, async () => 'row')
      carried.traceparent = traceCarrier()?.traceparent
      return { id: params.id }
    })
  }
}

describe('telemetry span behaviour on the real kernel', () => {
  it('exports a server span named by route pattern, with status, and a child db span under it', async () => {
    const collector = await fakeCollector()
    const { app, kernel } = await bootApp(collector.url, spanRoutes({}), undefined)
    try {
      const response = await kernel.fetch(new Request('http://localhost/users/42?secret=abc', { headers: { 'x-token': 'hidden' } }))
      assert.equal(response.status, 200)
      await response.text()
    } finally {
      await app.shutdown('test')
      await collector.close()
    }
    const server = collector.spans.find((span) => span.name === 'GET /users/:id')
    assert.ok(server, `server span not exported: ${JSON.stringify(collector.spans.map((s) => s.name))}`)
    assert.equal(server.kind, 2)
    assert.equal(attr(server, 'http.route'), '/users/:id')
    assert.equal(attr(server, 'http.response.status_code'), 200)
    assert.equal(attr(server, 'url.path'), '/users/42')
    const serialized = JSON.stringify(server)
    assert.ok(!serialized.includes('secret=abc'), 'query string leaked')
    assert.ok(!serialized.includes('hidden'), 'header value leaked')

    const db = collector.spans.find((span) => span.name === 'SELECT')
    assert.ok(db, 'missing db span')
    assert.equal(db.traceId, server.traceId)
    assert.equal(db.parentSpanId, server.spanId)
  })

  it('makes an incoming valid traceparent the parent of the server span', async () => {
    const collector = await fakeCollector()
    const { app, kernel } = await bootApp(collector.url, spanRoutes({}), undefined)
    try {
      const response = await kernel.fetch(new Request('http://localhost/users/7', { headers: { traceparent: VALID } }))
      await response.text()
    } finally {
      await app.shutdown('test')
      await collector.close()
    }
    const server = collector.spans.find((span) => span.name === 'GET /users/:id')
    assert.ok(server)
    assert.equal(server.traceId, PARENT_TRACE)
    assert.equal(server.parentSpanId, PARENT_SPAN)
  })

  it('ignores a malformed traceparent and starts a new trace', async () => {
    const collector = await fakeCollector()
    const { app, kernel } = await bootApp(collector.url, spanRoutes({}), undefined)
    try {
      const response = await kernel.fetch(new Request('http://localhost/users/8', { headers: { traceparent: 'garbage' } }))
      await response.text()
    } finally {
      await app.shutdown('test')
      await collector.close()
    }
    const server = collector.spans.find((span) => span.name === 'GET /users/:id')
    assert.ok(server)
    assert.notEqual(server.traceId, PARENT_TRACE)
    assert.equal(server.parentSpanId, undefined)
  })

  it('traceCarrier() inside a handler returns a traceparent for the active span', async () => {
    const collector = await fakeCollector()
    const carried: { traceparent?: string | undefined } = {}
    const { app, kernel } = await bootApp(collector.url, spanRoutes(carried), undefined)
    try {
      const response = await kernel.fetch(new Request('http://localhost/users/9'))
      await response.text()
    } finally {
      await app.shutdown('test')
      await collector.close()
    }
    assert.match(carried.traceparent ?? '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  })
})

describe('telemetry metrics route on the real kernel', () => {
  it('refuses scrapes without the token and serves Prometheus text with it', async () => {
    const { app, kernel } = await bootApp('http://127.0.0.1:9', () => {}, { token: TOKEN })
    try {
      const denied = await kernel.fetch(new Request('http://localhost/metrics'))
      assert.equal(denied.status, 401)
      await denied.text()

      const wrong = await kernel.fetch(new Request('http://localhost/metrics', { headers: { authorization: 'Bearer nope' } }))
      assert.equal(wrong.status, 401)
      await wrong.text()

      const allowed = await kernel.fetch(new Request('http://localhost/metrics', { headers: { authorization: `Bearer ${TOKEN}` } }))
      assert.equal(allowed.status, 200)
      assert.match(allowed.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/)
      const text = await allowed.text()
      assert.match(text, /^# TYPE http_server_request_duration_seconds histogram$/m)
      assert.match(text, /^# TYPE http_server_active_requests gauge$/m)
    } finally {
      await app.shutdown('test')
    }
  })
})
