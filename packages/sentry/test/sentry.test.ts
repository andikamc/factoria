import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as Sentry from '@sentry/node'
import { FactoriaError, createApp, createLogger } from '@factoria-js/core'
import { createHttpKernel, createRouter } from '@factoria-js/http'
import type { Router } from '@factoria-js/http'
import { schema } from '@factoria-js/validator'
import { captureException, sentry } from '../src/index.ts'
import type { SentryOptions } from '../src/index.ts'

const DSN = 'https://public@sentry.invalid/1'

/** An in-memory transport: nothing leaves the process. Counts flushes and keeps every envelope. */
interface Sent {
  readonly envelopes: unknown[]
  flushes: number
}

function fakeTransport(sent: Sent, flushFails = false) {
  return () => ({
    send: (envelope: unknown) => {
      sent.envelopes.push(envelope)
      return Promise.resolve({ statusCode: 200 })
    },
    flush: () => {
      sent.flushes += 1
      return flushFails ? Promise.reject(new Error('flush failed')) : Promise.resolve(true)
    },
  })
}

interface SentEvent {
  readonly tags?: Readonly<Record<string, unknown>>
  readonly extra?: Readonly<Record<string, unknown>>
}

/** The error events in the captured envelopes; a sent envelope is `[headers, [[itemHeader, payload], ...]]`. */
function reportedEvents(sent: Sent): SentEvent[] {
  return sent.envelopes.flatMap((envelope) => {
    const items = (envelope as [unknown, [{ readonly type?: string }, SentEvent][]])[1]
    return items.filter(([header]) => header.type === 'event').map(([, event]) => event)
  })
}

interface Harness {
  readonly app: ReturnType<typeof createApp>
  readonly sent: Sent
  readonly request: (path: string, init?: RequestInit) => Promise<Response>
}

async function boot(environment: string, options: Partial<SentryOptions>, register?: (router: Router) => void, flushFails = false): Promise<Harness> {
  // Each test starts from a closed client, so its own transport is the one initialised.
  await Sentry.close(2_000)
  const sent: Sent = { envelopes: [], flushes: 0 }
  const app = createApp({
    name: 'sentry-test',
    environment,
    debug: false,
    processEnv: {},
    loggerInstance: createLogger({ level: 'silent', destination: { write: () => undefined } }),
    plugins: [sentry({ dsn: DSN, init: { transport: fakeTransport(sent, flushFails) }, ...options })],
  })
  await app.run()
  const router = createRouter()
  register?.(router)
  app.container.instance('http.router', router)
  const kernel = await createHttpKernel(app)
  return { app, sent, request: (path, init) => kernel.fetch(new Request(`http://localhost${path}`, init)) }
}

describe('@factoria-js/sentry plugin', () => {
  it('does nothing outside production: no init, no report', async () => {
    const h = await boot('test', {}, (router) => router.get('/boom', () => {
      throw new Error('db is down')
    }))
    try {
      assert.equal(Sentry.isInitialized(), false)
      assert.equal((await h.request('/boom')).status, 500)
      captureException(new Error('manual'))
    } finally {
      await h.app.shutdown()
    }
    assert.deepEqual(h.sent.envelopes, [])
  })

  it('drops the default Http integration from the initialised client', async () => {
    const h = await boot('production', {})
    try {
      assert.equal(Sentry.getClient()?.getIntegrationByName('Http'), undefined)
    } finally {
      await h.app.shutdown()
    }
  })

  it('reports a thrown 500 with route, method, request id and path, and nothing from the query or headers', async () => {
    const h = await boot('production', {}, (router) => router.get('/users/:id', () => {
      throw new Error('db is down')
    }))
    const response = await h.request('/users/7?token=abc123', { headers: { authorization: 'Bearer top-secret' } })
    assert.equal(response.status, 500)
    await h.app.shutdown()

    const events = reportedEvents(h.sent)
    assert.equal(events.length, 1)
    assert.deepEqual(events[0]?.tags, { layer: 'http', method: 'GET', route: '/users/:id' })
    assert.equal(events[0]?.extra?.path, '/users/7')
    assert.equal(typeof events[0]?.extra?.requestId, 'string')
    // Frames carry source context from this test file, so check the request fields, not the whole envelope.
    const event = reportedEvents(h.sent)[0] as Record<string, unknown>
    const fields = JSON.stringify({ request: event.request, extra: event.extra, tags: event.tags })
    assert.ok(!fields.includes('abc123'))
    assert.ok(!fields.includes('top-secret'))
    assert.ok(!fields.includes('token='))
  })

  it('tags a 5xx FactoriaError with its fct_code and status', async () => {
    const h = await boot('production', {}, (router) => router.get('/x', () => {
      throw new FactoriaError('FCT_E049', 'unexpected')
    }))
    await h.request('/x')
    await h.app.shutdown()
    const tags = reportedEvents(h.sent)[0]?.tags
    assert.equal(tags?.fct_code, 'FCT_E049')
    assert.equal(tags?.status, '500')
  })

  it('does not report a 4xx FactoriaError or a validation failure', async () => {
    const h = await boot('production', {}, (router) => {
      router.get('/missing', () => {
        throw new FactoriaError('FCT_E040', 'no such thing')
      })
      router.post('/u', { body: schema.object({ name: schema.string().min(2) }) }, () => 'ok')
    })
    const missing = await h.request('/missing')
    const invalid = await h.request('/u', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"a"}' })
    assert.equal(missing.status, 404)
    assert.equal(invalid.status, 422)
    await h.app.shutdown()
    assert.deepEqual(reportedEvents(h.sent), [])
  })

  it('captureException is a no-op before init and when shouldReport says no', async () => {
    captureException(new Error('early'))
    const h = await boot('production', { shouldReport: () => false })
    captureException(new Error('filtered'))
    await h.app.shutdown()
    assert.deepEqual(reportedEvents(h.sent), [])
  })

  it('flushes on shutdown, and a flush failure does not fail the shutdown', async () => {
    const h = await boot('production', {})
    await h.app.shutdown()
    assert.equal(h.sent.flushes, 1)

    const failing = await boot('production', {}, undefined, true)
    await failing.app.shutdown()
    assert.equal(failing.sent.flushes, 1)
  })
})
