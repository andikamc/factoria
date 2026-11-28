import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createRouter } from '../src/index.ts'
import type { Middleware } from '../src/index.ts'
import { createTestServer } from './helpers.ts'

test('a middleware reads the route meta as ctx.route.meta, frozen', async () => {
  const seen: unknown[] = []
  const reader: Middleware = (ctx, next) => {
    seen.push(ctx.route?.meta)
    return next()
  }
  const server = await createTestServer({
    register: (router) => {
      router.get('/billing', { use: [reader], meta: { area: 'billing' } }, () => ({ ok: true }))
    },
  })
  assert.equal((await server.request('/billing')).status, 200)
  assert.deepEqual(seen, [{ area: 'billing' }])
  assert.equal(Object.isFrozen(seen[0]), true)
  await server.app.shutdown()
})

test('a route without meta has no ctx.route.meta', async () => {
  const seen: unknown[] = []
  const reader: Middleware = (ctx, next) => {
    seen.push(ctx.route?.meta)
    return next()
  }
  const server = await createTestServer({
    register: (router) => {
      router.get('/plain', { use: [reader] }, () => ({ ok: true }))
    },
  })
  assert.equal((await server.request('/plain')).status, 200)
  assert.deepEqual(seen, [undefined])
  await server.app.shutdown()
})

test('meta that is an array is refused with FCT_E045 at build time', () => {
  const router = createRouter()
  assert.throws(
    () => router.get('/bad', { meta: ['nope'] as unknown as Record<string, unknown> }, () => ({ ok: true })),
    (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E045',
  )
})

test('meta is copied, so later changes to the source object do not reach the route', async () => {
  const source: Record<string, unknown> = { area: 'billing' }
  const seen: unknown[] = []
  const reader: Middleware = (ctx, next) => {
    seen.push(ctx.route?.meta)
    return next()
  }
  const server = await createTestServer({
    register: (router) => {
      router.get('/copy', { use: [reader], meta: source }, () => ({ ok: true }))
    },
  })
  source.area = 'changed'
  await server.request('/copy')
  assert.deepEqual(seen, [{ area: 'billing' }])
  await server.app.shutdown()
})
