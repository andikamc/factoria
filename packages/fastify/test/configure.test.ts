import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createHttpServer } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { fastify } from '../src/index.ts'

// configure() runs on the Fastify instance; its hooks must run on real requests, while Factoria still owns routing and errors.
describe('fastify configure()', () => {
  it('runs an onRequest hook on every request without changing Factoria routing, bodies or errors', async () => {
    const seen: string[] = []
    const testApp = await createTestApp({
      routes: (router) => {
        router.post('/echo', async ({ request }) => ({ got: await request.json() }))
        router.get('/boom', () => {
          throw new Error('secret detail')
        })
      },
    })
    try {
      const driver = fastify({
        configure(instance) {
          instance.addHook('onRequest', (request, _reply, done) => {
            seen.push(`${request.method} ${request.url}`)
            done()
          })
        },
      })
      const server = await createHttpServer(testApp.app, { driver, host: '127.0.0.1', port: 0 })
      try {
        const { port } = await server.listen()
        const base = `http://127.0.0.1:${port}`
        const echo = await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' })
        assert.equal(echo.status, 200)
        assert.deepEqual(await echo.json(), { got: { a: 1 } })
        const boom = await fetch(`${base}/boom`)
        assert.equal(boom.status, 500)
        assert.doesNotMatch(await boom.text(), /secret detail/)
        assert.equal((await fetch(`${base}/missing`)).status, 404)
        assert.deepEqual(seen, ['POST /echo', 'GET /boom', 'GET /missing'])
      } finally {
        await server.close(2000)
      }
    } finally {
      await testApp.close()
    }
  })
})
