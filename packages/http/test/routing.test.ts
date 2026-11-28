import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createRouter, defineController, del, describeRoutes, generateRouteTypes, get, post, routes } from '../src/index.ts'
import type { HttpMethod, Middleware } from '../src/index.ts'
import { createTestServer, readJson } from './helpers.ts'

const users = defineController('users', {
  prefix: '/users',
  routes: {
    index: get('/', () => ({ list: true })),
    show: get('/:id', ({ params }) => ({ id: params.id })),
    store: post('/', () => 'stored'),
    destroy: del('/:id', ({ params }) => `deleted ${params.id}`),
  },
})

describe('routing', () => {
  it('names controller routes controller.key and lets `name` override', () => {
    const router = createRouter()
    router.controller(
      defineController('posts', { prefix: '/posts', routes: { show: get('/:id', () => 'x'), feed: get('/feed', { name: 'timeline' }, () => 'y') } }),
    )
    router.get('/ping', () => 'pong')
    assert.deepEqual(
      router.list().map((entry) => [entry.name, entry.method, entry.pattern]),
      [
        ['posts.show', 'GET', '/posts/:id'],
        ['timeline', 'GET', '/posts/feed'],
        [undefined, 'GET', '/ping'],
      ],
    )
  })

  it('exports `delete` through the routes object', () => {
    assert.equal(routes.delete, del)
    assert.equal(del('/x', () => 'y').method, 'DELETE')
  })

  it('rejects a regex pattern at boot (FCT_E045)', async () => {
    await assert.rejects(
      createTestServer({ register: (router) => router.get('/users/(\\d+)', () => 'x') }),
      { code: 'FCT_E045' },
    )
  })

  it('rejects duplicate names and duplicate method+pattern (FCT_E046)', () => {
    const sameName = createRouter()
    sameName.get('/a', { name: 'x' }, () => 'a')
    sameName.get('/b', { name: 'x' }, () => 'b')
    assert.throws(() => sameName.list(), { code: 'FCT_E046' })

    const samePattern = createRouter()
    samePattern.get('/a/:id', () => 'a')
    samePattern.get('/a/:other', () => 'b')
    assert.throws(() => samePattern.list(), { code: 'FCT_E046' })

    const differentMethods = createRouter()
    differentMethods.get('/a', () => 'a')
    differentMethods.post('/a', () => 'b')
    assert.equal(differentMethods.list().length, 2)
  })

  it('applies group prefix, middleware, plugins and name prefix', () => {
    const router = createRouter()
    const audit: Middleware = (_ctx, next) => next()
    router.group({ prefix: '/api', use: [audit], plugins: ['@acme/audit'], as: 'api' }, (api) => {
      api.group({ prefix: '/v1' }, (v1) => v1.add(get('/ping', { name: 'ping' }, () => 'pong')))
    })
    const [entry] = router.list()
    assert.equal(entry?.pattern, '/api/v1/ping')
    assert.equal(entry?.name, 'api.ping')
    assert.deepEqual(entry?.plugins, ['@acme/audit'])
    assert.deepEqual(entry?.middleware, ['audit'])
  })

  it('serves controller routes, with params from the prefix too', async () => {
    const server = await createTestServer({
      register: (router) => {
        router.controller(users)
        router.controller(defineController('orgs', { prefix: '/orgs/:org', routes: { show: get('/', ({ params }) => ({ org: (params as Record<string, string>).org })) } }))
      },
    })
    assert.deepEqual(await (await server.request('/users/7')).json(), { id: '7' })
    assert.deepEqual(await (await server.request('/users')).json(), { list: true })
    assert.equal(await (await server.request('/users/7', { method: 'DELETE' })).text(), 'deleted 7')
    assert.deepEqual(await (await server.request('/orgs/acme')).json(), { org: 'acme' })
  })

  it('serves a route file from config.routes (lazy loader with a default export)', async () => {
    const { defineRoutes } = await import('../src/index.ts')
    const file = defineRoutes((router) => router.get('/ping', () => 'pong'))
    const { createHttpKernel } = await import('../src/index.ts')
    const { createApp } = await import('@factoria-js/core')
    const app = createApp({ environment: 'test', processEnv: {}, loggerInstance: (await createTestServer()).logs.logger })
    await app.run()
    const kernel = await createHttpKernel(app, { routes: [() => Promise.resolve({ default: file })] })
    assert.equal(await (await kernel.fetch(new Request('http://localhost/ping'))).text(), 'pong')
  })

  it('answers 404 for unknown paths and 405 with Allow for a wrong method', async () => {
    const server = await createTestServer({ register: (router) => router.controller(users) })
    const missing = await server.request('/nope')
    assert.equal(missing.status, 404)
    assert.equal((await readJson(missing)).code, 'FCT_E040')

    const wrong = await server.request('/users', { method: 'PUT' })
    assert.equal(wrong.status, 405)
    assert.equal(wrong.headers.get('allow'), 'GET, HEAD, POST')
    assert.equal((await readJson(wrong)).code, 'FCT_E041')
  })

  it('serves HEAD from GET routes without a body, and ignores the trailing slash', async () => {
    const server = await createTestServer({ register: (router) => router.controller(users) })
    const head = await server.request('/users/7', { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(await head.text(), '')
    assert.equal((await server.request('/users/')).status, 200)
  })

  it('answers 400 FCT_E047 for malformed percent-encoding in the path', async () => {
    const server = await createTestServer({ register: (router) => router.controller(users) })
    const response = await server.request('/users/%E0%A4%A')
    assert.equal(response.status, 400)
    assert.equal((await readJson(response)).code, 'FCT_E047')
  })

  it('registers route aliases with optional per-alias deprecation and marks them in router.list()', async () => {
    const server = await createTestServer({
      register: (router) => {
        router.group({ prefix: '/api', as: 'api' }, (api) => {
          api.get(
            '/users/:id',
            {
              name: 'users.show',
              aliases: [
                '/members/:id',
                { path: '/v1/users/:id', deprecated: { at: '2026-01-01T00:00:00Z' } },
              ],
            },
            ({ params }) => ({ id: params.id }),
          )
        })
      },
    })

    const entries = server.router.list()
    assert.deepEqual(
      entries.map((entry) => ({ name: entry.name, pattern: entry.pattern, alias: entry.alias ?? false })),
      [
        { name: 'api.users.show', pattern: '/api/users/:id', alias: false },
        { name: undefined, pattern: '/api/members/:id', alias: true },
        { name: undefined, pattern: '/api/v1/users/:id', alias: true },
      ],
    )
    assert.match(generateRouteTypes(entries), /'api\.users\.show': \{ id: string \| number \}/)
    const described = describeRoutes(server.router)
    assert.equal(described.filter((d) => d.entry.alias).length, 2)

    const primary = await server.request('/api/users/42')
    assert.equal(primary.status, 200)
    assert.equal(primary.headers.get('deprecation'), null)
    assert.deepEqual(await readJson(primary), { id: '42' })

    const plainAlias = await server.request('/api/members/42')
    assert.equal(plainAlias.status, 200)
    assert.equal(plainAlias.headers.get('deprecation'), null)
    assert.deepEqual(await readJson(plainAlias), { id: '42' })

    const deprecatedAlias = await server.request('/api/v1/users/42')
    assert.equal(deprecatedAlias.status, 200)
    assert.equal(deprecatedAlias.headers.get('deprecation'), `@${Date.parse('2026-01-01T00:00:00Z') / 1000}`)
    assert.deepEqual(await readJson(deprecatedAlias), { id: '42' })
  })

  it('refuses alias collisions (FCT_E046) and invalid aliases (FCT_E045)', async () => {
    const collidePrimary = createRouter()
    collidePrimary.get('/a', { aliases: ['/a'] }, () => 'a')
    assert.throws(() => collidePrimary.list(), { code: 'FCT_E046' })

    const collideOther = createRouter()
    collideOther.get('/a', () => 'a')
    collideOther.get('/b', { aliases: ['/a'] }, () => 'b')
    assert.throws(() => collideOther.list(), { code: 'FCT_E046' })

    await assert.rejects(
      createTestServer({
        register: (router) => {
          router.get('/a', { aliases: ['/x'] }, () => 'a')
          router.get('/x', () => 'x')
        },
      }),
      { code: 'FCT_E046' },
    )

    const bad = createRouter()
    assert.throws(() => bad.get('/ok', { aliases: 'bad' as never }, () => 'x'), { code: 'FCT_E045' })
    assert.throws(() => bad.get('/ok', { aliases: [123 as never] }, () => 'x'), { code: 'FCT_E045' })
    assert.throws(() => bad.get('/ok', { aliases: [{ path: '/(\\d+)' }] }, () => 'x'), { code: 'FCT_E045' })
  })

  it('registers routes dynamically with router.on() and applies the same validation', async () => {
    const method: HttpMethod = 'OPTIONS'
    const server = await createTestServer({
      register: (router) => {
        router.on(method, '/items/:id', ({ params }) => ({ method, id: params.id }))
        router.group({ prefix: '/v2' }, (v2) => {
          v2.on('POST', '/echo', { name: 'v2.echo' }, () => 'echoed')
        })
      },
    })
    assert.deepEqual(await readJson(await server.request('/items/9', { method: 'OPTIONS' })), { method: 'OPTIONS', id: '9' })
    assert.equal(await (await server.request('/v2/echo', { method: 'POST' })).text(), 'echoed')
    assert.throws(() => server.router.on('TRACE' as HttpMethod, '/x', () => 'x'), { code: 'FCT_E045' })
    assert.throws(() => server.router.on('GET', '/bad/(\\d+)', () => 'x'), { code: 'FCT_E045' })
  })
})
