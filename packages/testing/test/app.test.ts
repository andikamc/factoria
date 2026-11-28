import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { definePlugin, defineEnv, Env, FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { defineRoutes, http } from '@factoria-js/http'
import { schema } from '@factoria-js/validator'
import type { StandardSchemaV1 } from '@factoria-js/core'
import { createTestApp } from '../src/index.ts'

declare module '@factoria-js/core' {
  interface HttpContext {
    audit: { record(action: string): void; entries: readonly string[] }
  }
  interface ContainerBindings {
    'test.greeter': { greet(): string }
  }
}

/** Design §13 sample, adapted: binds a service, adds an `http:response` hook and `extend.context('audit', …)`. */
const audit = definePlugin({
  name: '@acme/audit',
  register({ container }) {
    container.singleton('test.greeter', () => ({ greet: () => 'hello' }))
  },
  boot({ hooks, extend }) {
    hooks.filter('http:response', (response) => {
      response.headers.set('x-audited', '1')
      return response
    })
    extend.context('audit', () => {
      const entries: string[] = []
      return { record: (action: string) => void entries.push(action), entries }
    })
  },
})

/** The kernel only parses a request body for routes that declare a body schema; this one accepts anything. */
const anyBody: StandardSchemaV1<unknown, unknown> = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } }

describe('createTestApp lifecycle', () => {
  it('boots, records lifecycle hooks once each, and closes', async () => {
    const testApp = await createTestApp()
    assert.equal(testApp.app.state, 'ready')
    for (const name of ['app:booting', 'app:booted', 'app:ready'] as const) assert.equal(testApp.hooks.count(name), 1, name)
    assert.equal(testApp.hooks.calls('app:booted')[0]?.[0], testApp.app)
    const result = await testApp.close()
    assert.equal(result.exitCode, 0)
    assert.equal(testApp.app.state, 'terminated')
    assert.equal(testApp.hooks.count('app:terminating'), 0, 'recorder stopped before shutdown')
    assert.equal(testApp.close(), testApp.close(), 'close() returns the same promise')
  })

  it('applies defaults, lets caller options override them, and keeps the capturing logger', async () => {
    await using testApp = await createTestApp()
    assert.equal(testApp.app.name, 'test-app')
    assert.equal(testApp.app.env, 'test')
    assert.equal(testApp.app.debug, false)
    await using named = await createTestApp({ name: 'custom', debug: true, logLevel: 'info' })
    assert.equal(named.app.name, 'custom')
    assert.equal(named.app.debug, true)
    assert.equal(named.logs.logger.level, 'info')
    named.app.logger.info('hello logs')
    assert.equal(named.logs.find('info', 'hello logs').length, 1)
    named.logs.clear()
    assert.equal(named.logs.records.length, 0)
  })

  it('disposes with `await using`', async () => {
    let shutdownRan = false
    const probe = definePlugin({ name: '@acme/probe', shutdown: () => void (shutdownRan = true) })
    {
      await using testApp = await createTestApp({ plugins: [probe()] })
      assert.equal(shutdownRan, false)
      assert.equal(testApp.app.state, 'ready')
    }
    assert.equal(shutdownRan, true)
  })

  it('accepts the function form of plugins and passes it the validated env', async () => {
    const seen: unknown[] = []
    const flagProbe = definePlugin({
      name: '@acme/flag-probe',
      register() {
        seen.push('registered')
      },
    })
    await using testApp = await createTestApp({
      env: defineEnv({ FLAG: Env.boolean({ default: true }) }),
      plugins: (env) => {
        seen.push(env.FLAG)
        return [flagProbe()]
      },
    })
    assert.equal(testApp.app.state, 'ready')
    assert.deepEqual(seen, [true, 'registered'])
  })

  it('stops at "registered" with start: false', async () => {
    await using testApp = await createTestApp({ start: false })
    assert.equal(testApp.app.state, 'registered')
    assert.equal(testApp.hooks.count('app:booting'), 0)
  })

  it('emit() fires hooks as the framework would and records them', async () => {
    await using testApp = await createTestApp()
    const seen: string[] = []
    testApp.app.hooks.on('app:terminating', (_app, reason) => void seen.push(reason))
    await testApp.emit('app:terminating', testApp.app, 'manual')
    assert.deepEqual(seen, ['manual'])
    assert.equal(testApp.hooks.count('app:terminating'), 1)
  })

  it('records events emitted through app.events', async () => {
    await using testApp = await createTestApp()
    assert.equal(testApp.events.emitted('anything' as never).length, 0)
  })
})

describe('startup failure', () => {
  it('rejects with the original error and disposes what boot created', async () => {
    let disposed = false
    const boom = new Error('boot exploded')
    const failing = definePlugin({
      name: '@acme/failing',
      register({ container }) {
        container.singleton('test.greeter', () => ({ greet: () => 'x', [Symbol.dispose]: () => void (disposed = true) }) as never)
      },
      boot({ container }) {
        container.make('test.greeter')
        throw boom
      },
    })
    await assert.rejects(createTestApp({ plugins: [failing()] }), (error: unknown) => {
      assert.ok(error instanceof FactoriaError)
      assert.equal(error.code, 'FCT_E025')
      assert.equal(error.cause, boom)
      return true
    })
    assert.equal(disposed, true)
  })

  it('shuts down and rethrows when register fails', async () => {
    const bad = definePlugin({
      name: '@acme/bad-register',
      register() {
        throw new Error('register exploded')
      },
    })
    await assert.rejects(createTestApp({ plugins: [bad()] }), /register exploded/)
  })

  it('rethrows when routes() itself throws', async () => {
    await assert.rejects(
      createTestApp({
        routes: () => {
          throw new Error('bad routes')
        },
      }),
      /bad routes/,
    )
  })
})

describe('swap()', () => {
  it('shows the swapped service in a handler and restores it on close', async () => {
    const testApp = await createTestApp({
      plugins: [audit()],
      routes: (router) => router.get('/greet', ({ url }) => ({ greeting: testApp.app.container.make('test.greeter').greet(), path: url.pathname })),
    })
    await testApp.http.get('/greet').then((r) => r.assertStatus(200).assertJson({ greeting: 'hello' }))
    testApp.swap('test.greeter', () => ({ greet: () => 'faked' }))
    await testApp.http.get('/greet').then((r) => r.assertJson({ greeting: 'faked', path: '/greet' }))
    const { container } = testApp.app
    await testApp.close()
    // `restore()` ran before shutdown disposed the container, so the original binding is back.
    assert.equal(container.bindings().find((b) => b.token.includes('test.greeter'))?.swapped, false)
  })
})

describe('plugin installed through createTestApp', () => {
  it('fires the http:response hook and exposes ctx.audit to the handler', async () => {
    await using testApp = await createTestApp({
      plugins: [audit()],
      routes: (router) =>
        router.get('/x', (ctx: HttpContext) => {
          ctx.audit.record('viewed x')
          return { entries: ctx.audit.entries }
        }),
    })
    const response = await testApp.http.get('/x')
    response.assertStatus(200).assertHeader('x-audited', '1').assertJson({ entries: ['viewed x'] })
    assert.equal(testApp.app.plugins.some((p) => p.name === '@acme/audit'), true)
  })

  it('records http:* hooks even when a route-scoped plugin makes the kernel use scoped emitters', async () => {
    const scopedPlugin = definePlugin({ name: '@acme/scoped', boot: ({ hooks }) => void hooks.on('http:request', () => {}) })
    await using testApp = await createTestApp({
      plugins: [{ plugin: scopedPlugin(), scope: 'routes' }],
      routes: (router) => router.get('/plain', () => 'plain'),
    })
    ;(await testApp.http.get('/plain')).assertStatus(200)
    assert.equal(testApp.hooks.count('http:request'), 1)
    assert.equal(testApp.hooks.count('http:routeMatched'), 1)
  })

  it('serves routes through the real http() plugin and reuses http.config', async () => {
    await using testApp = await createTestApp({
      plugins: [http({ routes: [defineRoutes((router) => router.get('/ping', () => 'pong'))] })],
      routes: (router) => router.get('/extra', () => 'extra'),
    })
    assert.equal(testApp.app.container.has('http.config'), true)
    const ping = await testApp.http.get('/ping')
    ping.assertStatus(200)
    assert.equal(ping.text, 'pong')
    assert.equal((await testApp.http.get('/extra')).text, 'extra')
    assert.equal(await testApp.kernel(), await testApp.kernel(), 'kernel is created once')
    assert.equal(testApp.http, testApp.http)
  })

  it('honours options.server over the plugin config', async () => {
    await using testApp = await createTestApp({
      server: { routes: [defineRoutes((router) => router.get('/only', () => 'only'))] },
    })
    assert.equal((await testApp.http.get('/only')).text, 'only')
    ;(await testApp.http.get('/ping')).assertProblem(404, 'FCT_E040')
  })
})

describe('http test client against the kernel', () => {
  it('handles GET, JSON, form and query arrays', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.get('/q', ({ query }) => ({ query }))
        router.post('/j', { body: anyBody }, ({ body }) => ({ body }))
        router.put('/j', ({ method }) => ({ method }))
        router.patch('/j', ({ method }) => ({ method }))
        router.delete('/j', ({ method }) => ({ method }))
      },
    })
    const { http: client } = testApp
    ;(await client.get('/q', { query: { a: 1, b: true, tag: ['x', 2] } })).assertJson({ query: { a: '1', b: 'true', tag: ['x', '2'] } })
    ;(await client.post('/j', { json: { name: 'ada', nested: { n: 1 } } })).assertStatus(200).assertJson({ body: { name: 'ada' } })
    ;(await client.post('/j', { form: { name: 'grace' } })).assertJson({ body: { name: 'grace' } })
    ;(await client.put('/j')).assertJson({ method: 'PUT' })
    ;(await client.patch('/j')).assertJson({ method: 'PATCH' })
    ;(await client.delete('/j')).assertJson({ method: 'DELETE' })
    ;(await client.request('post', '/j', { body: '{"raw":true}', headers: { 'content-type': 'application/json' } })).assertJson({ body: { raw: true } })
  })

  it('asserts problem responses for 404 and 422 with a validator schema', async () => {
    await using testApp = await createTestApp({
      routes: (router) => router.post('/u', { body: schema.object({ name: schema.string().min(2) }) }, () => 'ok'),
    })
    ;(await testApp.http.get('/nope')).assertProblem(404, 'FCT_E040').assertProblem(404)
    const invalid = await testApp.http.post('/u', { json: { name: 'a' } })
    invalid.assertProblem(422, 'FCT_E042')
    assert.ok(invalid.json<{ errors: unknown[] }>().errors.length > 0)
    ;(await testApp.http.post('/u', { json: { name: 'ok!' } })).assertStatus(200)
    assert.throws(() => invalid.assertProblem(422, 'FCT_E040'), /expected problem code FCT_E040/)
  })

  it('sends default headers with withHeaders()', async () => {
    await using testApp = await createTestApp({ routes: (router) => router.get('/h', ({ headers }) => ({ token: headers.get('authorization') })) })
    const authed = testApp.http.withHeaders({ authorization: 'Bearer t' })
    ;(await authed.get('/h')).assertJson({ token: 'Bearer t' })
    ;(await testApp.http.get('/h')).assertJson({ token: null })
    ;(await authed.withHeaders({ authorization: 'Bearer u' }).get('/h')).assertJson({ token: 'Bearer u' })
  })

  it('loads @factoria-js/http lazily and exposes a working kernel', async () => {
    await using testApp = await createTestApp()
    assert.equal(typeof (await testApp.kernel()).fetch, 'function')
  })
})
