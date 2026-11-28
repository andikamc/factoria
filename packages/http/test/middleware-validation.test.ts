import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { schema } from '@factoria-js/validator'
import type { StandardSchemaV1 } from '@factoria-js/core'
import { definePlugin } from '@factoria-js/core'
import { defineController, get, post } from '../src/index.ts'
import type { Middleware, ValidatorAdapter } from '../src/index.ts'
import { createTestServer, foreignSchema, readJson } from './helpers.ts'

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

describe('typed handlers', () => {
  it('derives params, query and body types (checked by tsc, never called)', () => {
    const body = schema.object({ email: schema.string() })
    // Never called: the point is that this function type-checks and its two errors are caught.
    const typed = () => {
      get('/:id', ({ params }) => {
        const ok: string = params.id
        // @ts-expect-error idx is not a parameter of '/:id'
        void params.idx
        return ok
      })
      post('/users', { body }, ({ body: input }) => {
        const email: string = input.email
        // @ts-expect-error `name` is not in the body schema
        void input.name
        return email
      })
      get('/files/*path', ({ params }) => params.path)
      get('/posts/:id?', ({ params }) => {
        const maybe: string | undefined = params.id
        return maybe
      })
    }
    assert.equal(typeof typed, 'function')
  })
})

describe('middleware', () => {
  it('runs global → group → controller → route middleware in order, then unwinds', async () => {
    const order: string[] = []
    const tag =
      (name: string): Middleware =>
      async (_ctx, next) => {
        order.push(`${name}:in`)
        const response = await next()
        order.push(`${name}:out`)
        return response
      }
    const server = await createTestServer({
      config: { middleware: [tag('global')] },
      register: (router) => {
        router.group({ prefix: '/api', use: [tag('group')] }, (api) => {
          api.controller(
            defineController('items', {
              prefix: '/items',
              use: [tag('controller')],
              routes: { show: get('/', { use: [tag('route')] }, () => { order.push('handler'); return 'ok' }) },
            }),
          )
        })
      },
    })
    const response = await server.request('/api/items')
    assert.equal(await response.text(), 'ok')
    assert.deepEqual(order, ['global:in', 'group:in', 'controller:in', 'route:in', 'handler', 'route:out', 'controller:out', 'group:out', 'global:out'])
  })

  it('lets middleware short-circuit and add typed data to ctx.state', async () => {
    const auth: Middleware = (ctx, next) => {
      if (ctx.headers.get('authorization') !== 'Bearer good') return Promise.resolve(Response.json({ denied: true }, { status: 401 }))
      ctx.state.user = 'ana'
      return next()
    }
    const server = await createTestServer({ register: (router) => router.get('/me', { use: [auth] }, ({ state }) => ({ user: state.user })) })
    assert.equal((await server.request('/me')).status, 401)
    assert.deepEqual(await (await server.request('/me', { headers: { authorization: 'Bearer good' } })).json(), { user: 'ana' })
  })

  it('resolves named middleware from extend.middleware, loading a Lazy once', async () => {
    let loads = 0
    const plugin = definePlugin({
      name: '@acme/named',
      boot({ extend }) {
        extend.middleware('stamp', () => {
          loads++
          return Promise.resolve({ default: ((ctx, next) => { ctx.state.stamped = true; return next() }) as Middleware })
        })
      },
    })
    const server = await createTestServer({
      plugins: [plugin()],
      register: (router) => router.get('/x', { use: ['stamp'] }, ({ state }) => ({ stamped: state.stamped })),
    })
    await server.request('/x')
    assert.deepEqual(await (await server.request('/x')).json(), { stamped: true })
    assert.equal(loads, 1)
  })

  it('fails at boot, naming the middleware, when a name is unknown', async () => {
    await assert.rejects(
      createTestServer({ register: (router) => router.get('/x', { use: ['nope'] }, () => 'x') }),
      (error: Error) => error.message.includes('"nope"') && (error as { code?: string }).code === 'FCT_E025',
    )
    await assert.rejects(createTestServer({ config: { middleware: ['missing'] } }), { code: 'FCT_E025' })
  })

  it('a middleware that returns a non-Response is a 500', async () => {
    const bad = (() => 'oops') as unknown as Middleware
    const server = await createTestServer({ register: (router) => router.get('/x', { use: [bad] }, () => 'x') })
    const response = await server.request('/x')
    assert.equal(response.status, 500)
    assert.equal((await readJson(response)).detail, undefined)
  })
})

describe('validation', () => {
  const builtIn = schema.object({ email: schema.string().email(), age: schema.number().int().optional() })
  const foreign = foreignSchema<{ email: string }>((value) => {
    const email = (value as { email?: unknown } | undefined)?.email
    return typeof email === 'string' && email.includes('@') ? { value: { email } } : { issues: [{ message: 'Invalid email', path: ['email'] }] }
  })

  for (const [label, body] of [['@factoria-js/validator schema', builtIn], ['a foreign Standard Schema', foreign]] as const) {
    it(`validates the body with ${label}`, async () => {
      const server = await createTestServer({ register: (router) => router.post('/users', { body }, ({ body: input }) => ({ email: (input as { email: string }).email })) })
      const ok = await server.request('/users', json({ email: 'a@b.co' }))
      assert.equal(ok.status, 200)
      assert.deepEqual(await ok.json(), { email: 'a@b.co' })

      const bad = await server.request('/users', json({ email: 'nope' }))
      assert.equal(bad.status, 422)
      assert.equal(bad.headers.get('content-type'), 'application/problem+json')
      const problem = await readJson(bad)
      assert.equal(problem.code, 'FCT_E042')
      assert.deepEqual(problem.errors.map((issue: { pointer: string }) => issue.pointer), ['#/body/email'])
    })
  }

  it('awaits an async foreign schema', async () => {
    const asyncSchema = foreignSchema<string>(async (value) => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return typeof value === 'string' ? { value: value.toUpperCase() } : { issues: [{ message: 'Expected text' }] }
    })
    const server = await createTestServer({ register: (router) => router.post('/shout', { body: asyncSchema }, ({ body }) => body) })
    const ok = await server.request('/shout', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hi' })
    assert.equal(await ok.text(), 'HI')
  })

  it('collects issues from params, query and body with RFC 6901 pointers', async () => {
    const issue = (path: StandardSchemaV1.Issue['path']): StandardSchemaV1<unknown, never> => foreignSchema<never>(() => ({ issues: [{ message: 'bad', path }] }))
    const server = await createTestServer({
      register: (router) =>
        router.post('/t/:id', { params: issue(['id']), query: issue(['a/b', { key: 'c~d' }]), body: issue(['items', 0, { key: 'name' }]) }, () => 'unreachable'),
    })
    const response = await server.request('/t/1?x=1', json({}))
    const pointers = (await readJson(response)).errors.map((entry: { pointer: string }) => entry.pointer)
    assert.deepEqual(pointers, ['#/params/id', '#/query/a~1b/c~0d', '#/body/items/0/name'])
  })

  it('coerces query values through a schema and exposes repeated keys as arrays', async () => {
    const query = schema.object({ page: schema.coerceNumber().int() })
    const server = await createTestServer({
      register: (router) => {
        router.get('/list', { query }, ({ query: parsed }) => ({ page: parsed.page }))
        router.get('/tags', ({ query: raw }) => raw)
      },
    })
    assert.deepEqual(await (await server.request('/list?page=3')).json(), { page: 3 })
    assert.equal((await server.request('/list?page=x')).status, 422)
    assert.deepEqual(await (await server.request('/tags?t=a&t=b&u=c')).json(), { t: ['a', 'b'], u: 'c' })
  })

  it('answers 415 for an unsupported content type only when the route has a body schema', async () => {
    const body = schema.object({ a: schema.string() })
    const server = await createTestServer({
      register: (router) => {
        router.post('/with', { body }, () => 'x')
        router.post('/without', ({ body: raw }) => ({ body: raw ?? null }))
      },
    })
    const rejected = await server.request('/with', { method: 'POST', headers: { 'content-type': 'application/xml' }, body: '<a/>' })
    assert.equal(rejected.status, 415)
    assert.equal((await readJson(rejected)).code, 'FCT_E048')
    assert.deepEqual(await (await server.request('/without', { method: 'POST', headers: { 'content-type': 'application/xml' }, body: '<a/>' })).json(), { body: null })
  })

  it('answers 400 FCT_E047 for malformed JSON', async () => {
    const server = await createTestServer({ register: (router) => router.post('/x', { body: schema.object({}) }, () => 'x') })
    const response = await server.request('/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":' })
    assert.equal(response.status, 400)
    assert.equal((await readJson(response)).code, 'FCT_E047')
  })

  it('parses urlencoded forms, with repeated keys as arrays', async () => {
    const server = await createTestServer({ register: (router) => router.post('/f', { body: foreignSchema((value) => ({ value })) }, ({ body }) => body) })
    const response = await server.request('/f', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1&b=2&b=3' })
    assert.deepEqual(await response.json(), { a: '1', b: ['2', '3'] })
  })

  it('uses extend.validator adapters for schemas that are not Standard Schema', async () => {
    const isPositive = { positive: true }
    const adapter: ValidatorAdapter = {
      accepts: (candidate) => candidate === isPositive,
      toStandard: () => foreignSchema<number>((value) => (typeof value === 'number' && value > 0 ? { value } : { issues: [{ message: 'must be positive' }] })),
    }
    const plugin = definePlugin({ name: '@acme/validator', boot: ({ extend }) => extend.validator(adapter) })
    const server = await createTestServer({
      plugins: [plugin()],
      register: (router) => router.post('/n', { body: isPositive as unknown as StandardSchemaV1 }, ({ body }) => ({ n: body })),
    })
    assert.deepEqual(await (await server.request('/n', json(3))).json(), { n: 3 })
    assert.equal((await server.request('/n', json(-1))).status, 422)
  })
})

describe('response schemas', () => {
  const publicUser = schema.object({ id: schema.number(), name: schema.string() })

  it('strips fields that are not in the response schema', async () => {
    const server = await createTestServer({
      register: (router) => router.get('/me', { response: publicUser }, () => ({ id: 1, name: 'Ana', passwordHash: 'secret' })),
    })
    const body = await readJson(await server.request('/me'))
    assert.deepEqual(body, { id: 1, name: 'Ana' })
    assert.ok(!('passwordHash' in body))
  })

  it('fails with FCT_E050 and leaks nothing when the output does not match', async () => {
    const server = await createTestServer({ register: (router) => router.get('/me', { response: publicUser }, () => ({ id: 'one' }) as never) })
    const response = await server.request('/me')
    assert.equal(response.status, 500)
    const problem = await readJson(response)
    assert.equal(problem.code, 'FCT_E050')
    assert.equal(problem.detail, undefined)
    assert.ok(!JSON.stringify(problem).includes('one'))
    const logged = server.logs.lines.find((line) => line.code === 'FCT_E050')
    assert.ok(logged, 'the failure is logged with its code')
  })

  it('does not validate a Response returned by the handler', async () => {
    const server = await createTestServer({ register: (router) => router.get('/raw', { response: publicUser }, ({ response }) => response.json({ anything: 1 }) as never) })
    assert.deepEqual(await (await server.request('/raw')).json(), { anything: 1 })
  })
})

describe('response conversion', () => {
  it('maps string, undefined, JSON, and helper responses', async () => {
    const server = await createTestServer({
      register: (router) => {
        router.get('/text', () => 'hello')
        router.get('/none', () => undefined)
        router.get('/json', () => ({ a: 1 }))
        router.post('/created', ({ response }) => response.created({ id: 1 }, '/things/1'))
        router.get('/go', ({ response }) => response.redirect('/elsewhere'))
        router.get('/evil', ({ response }) => response.redirect('//evil.example'))
        router.get('/abs', ({ response }) => response.redirect('https://ok.example/x', 301))
        router.get('/cookies', ({ response }) => {
          response.headers.append('set-cookie', 'a=1')
          response.headers.append('set-cookie', 'b=2')
          response.headers.set('x-extra', '1')
          return { ok: true }
        })
      },
    })
    const text = await server.request('/text')
    assert.equal(text.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.equal((await server.request('/none')).status, 204)
    assert.equal((await server.request('/json')).headers.get('content-type'), 'application/json; charset=utf-8')
    const created = await server.request('/created', { method: 'POST' })
    assert.equal(created.status, 201)
    assert.equal(created.headers.get('location'), '/things/1')
    const go = await server.request('/go')
    assert.equal(go.status, 302)
    assert.equal(go.headers.get('location'), '/elsewhere')
    // Was 500 FCT_E049; an unsafe target is now a 400 FCT_E047 (F10).
    assert.equal((await server.request('/evil')).status, 400)
    assert.equal((await server.request('/abs')).status, 301)
    const cookies = await server.request('/cookies')
    assert.deepEqual(cookies.headers.getSetCookie(), ['a=1', 'b=2'])
    assert.equal(cookies.headers.get('x-extra'), '1')
  })
})
