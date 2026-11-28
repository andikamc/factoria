/**
 * One small app, booted on every driver, must answer identically.
 * Shared by the fastify and hono packages' `sample-app.test.ts`.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { StandardSchemaV1 } from '@factoria-js/core'
import { createHttpServer, node } from '@factoria-js/http'
import type { HttpDriver, Router } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { hono } from '../../hono/src/index.ts'
import { fastify } from '../src/index.ts'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const signupBody: StandardSchemaV1<unknown, { email: string }> = {
  '~standard': {
    version: 1,
    vendor: 'sample-app',
    validate: (value) =>
      isRecord(value) && typeof value.email === 'string' && value.email.includes('@')
        ? { value: { email: value.email } }
        : { issues: [{ message: 'Invalid email', path: ['email'] }] },
  },
}

const pageQuery: StandardSchemaV1<unknown, { page: number }> = {
  '~standard': {
    version: 1,
    vendor: 'sample-app',
    validate: (value) => {
      const page = isRecord(value) ? Number(value.page) : Number.NaN
      return Number.isInteger(page) && page > 0 ? { value: { page } } : { issues: [{ message: 'page must be a positive integer', path: ['page'] }] }
    },
  },
}

function registerRoutes(router: Router): void {
  router.post('/users', { body: signupBody }, ({ body, response }) => response.created({ email: body.email }))
  router.get('/page', { query: pageQuery }, ({ query }) => ({ page: query.page, type: typeof query.page }))
  router.get('/boom', () => {
    throw new Error('db password is hunter2')
  })
  router.get('/stream', ({ response }) =>
    response.stream(
      (async function* () {
        yield 'one\n'
        yield 'two\n'
        yield 'three\n'
      })(),
      { contentType: 'text/event-stream' },
    ),
  )
}

export interface Observed {
  readonly status: number
  readonly contentType: string | null
  readonly nosniff: string | null
  readonly poweredBy: string | null
  readonly body: unknown
}

async function observe(response: Response): Promise<Observed> {
  const contentType = response.headers.get('content-type')
  const text = await response.text()
  let body: unknown = text
  if (contentType?.includes('json') === true) {
    const parsed = JSON.parse(text) as unknown
    // The request id is unique per request; its presence is asserted, its value is not comparable.
    if (isRecord(parsed) && typeof parsed.requestId === 'string') {
      assert.equal(parsed.requestId, response.headers.get('x-request-id'))
      body = { ...parsed, requestId: '<request-id>' }
    } else body = parsed
  }
  return { status: response.status, contentType, nosniff: response.headers.get('x-content-type-options'), poweredBy: response.headers.get('x-powered-by'), body }
}

const json = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) })

/** Boots the sample app on `driver`, runs every probe request, and always closes the server. */
async function runOn(driver: HttpDriver): Promise<Record<string, Observed>> {
  const testApp = await createTestApp({ routes: registerRoutes })
  try {
    const server = await createHttpServer(testApp.app, { driver, host: '127.0.0.1', port: 0 })
    try {
      const { port } = await server.listen()
      const base = `http://127.0.0.1:${port}`
      return {
        created: await observe(await fetch(`${base}/users`, json({ email: 'ana@example.com' }))),
        invalidBody: await observe(await fetch(`${base}/users`, json({ email: 'nope' }))),
        coercedQuery: await observe(await fetch(`${base}/page?page=3`)),
        invalidQuery: await observe(await fetch(`${base}/page?page=x`)),
        error: await observe(await fetch(`${base}/boom`)),
        notFound: await observe(await fetch(`${base}/missing`)),
        stream: await observe(await fetch(`${base}/stream`)),
      }
    } finally {
      await server.close(2000)
    }
  } finally {
    await testApp.close()
  }
}

/** Registers the cross-driver comparison; node is the reference the other drivers must match. */
export function sampleAppSuite(): void {
  describe('sample app on node, fastify and hono', () => {
    it('answers identically on all three drivers', async () => {
      const reference = await runOn(node())
      assert.equal(reference.created?.status, 201)
      assert.equal(reference.invalidBody?.status, 422)
      assert.equal(reference.error?.status, 500)
      assert.equal(reference.stream?.body, 'one\ntwo\nthree\n')
      assert.equal(reference.poweredBy, undefined)

      assert.deepEqual(await runOn(fastify()), reference, 'fastify matches node')
      assert.deepEqual(await runOn(hono()), reference, 'hono matches node')
    })
  })
}
