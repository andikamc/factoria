import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { describe, it } from 'node:test'
import { definePlugin } from '@factoria-js/core'
import { schema } from '@factoria-js/validator'
import { generateRouteTypes, route, routeFrom } from '../src/index.ts'
import { createTestServer, httpHooks, readJson } from './helpers.ts'

describe('Problem Details', () => {
  it('404 has type, title, status, code and requestId, as application/problem+json', async () => {
    const server = await createTestServer()
    const response = await server.request('/missing')
    assert.equal(response.status, 404)
    assert.equal(response.headers.get('content-type'), 'application/problem+json')
    const problem = await readJson(response)
    assert.deepEqual(
      { type: problem.type, title: problem.title, status: problem.status, code: problem.code },
      { type: 'urn:factoria:error:FCT_E040', title: 'Not Found', status: 404, code: 'FCT_E040' },
    )
    assert.equal(problem.requestId, response.headers.get('x-request-id'))
  })

  it('422 lists errors with pointers', async () => {
    const server = await createTestServer({ register: (router) => router.post('/u', { body: schema.object({ name: schema.string().min(2) }) }, () => 'ok') })
    const response = await server.request('/u', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"a"}' })
    assert.equal(response.status, 422)
    assert.equal(response.headers.get('content-type'), 'application/problem+json')
    const problem = await readJson(response)
    assert.equal(problem.code, 'FCT_E042')
    assert.equal(problem.errors[0].pointer, '#/body/name')
    assert.equal(typeof problem.errors[0].detail, 'string')
    assert.ok(problem.requestId)
  })

  it('500 never leaks the message when debug is off, and is logged with the request id', async () => {
    const server = await createTestServer({ register: (router) => router.get('/boom', () => { throw new Error('db password is hunter2') }) })
    const response = await server.request('/boom')
    assert.equal(response.status, 500)
    const text = await response.text()
    assert.ok(!text.includes('hunter2'))
    const problem = JSON.parse(text)
    assert.equal(problem.code, 'FCT_E049')
    assert.equal(problem.detail, undefined)
    const logged = server.logs.lines.find((line) => line.level === 'error' && line.requestId === problem.requestId)
    assert.ok(logged, 'the 5xx is logged at error level with the request id')
  })

  it('500 shows the message when debug is on', async () => {
    const server = await createTestServer({ app: { debug: true }, register: (router) => router.get('/boom', () => { throw new Error('visible') }) })
    assert.equal((await readJson(await server.request('/boom'))).detail, 'visible')
  })

  it('does not log 4xx at error level', async () => {
    const server = await createTestServer()
    await server.request('/missing')
    assert.equal(server.logs.lines.filter((line) => line.level === 'error').length, 0)
  })

  it('a handler can throw a FactoriaError and its status is used', async () => {
    const { FactoriaError } = await import('@factoria-js/core')
    const server = await createTestServer({ register: (router) => router.get('/x', () => { throw new FactoriaError('FCT_E040', 'no such thing') }) })
    const response = await server.request('/x')
    assert.equal(response.status, 404)
    assert.equal((await readJson(response)).detail, 'no such thing')
  })
})

describe('hooks', () => {
  it('fires http:request, routeMatched, beforeHandler, response once each, and not error', async () => {
    const server = await createTestServer({ register: (router) => router.get('/h', () => 'ok') })
    const hooks = httpHooks(server.app.hooks)
    const fired: string[] = []
    hooks.on('http:request', () => void fired.push('request'))
    hooks.on('http:routeMatched', (ctx) => void fired.push(`routeMatched:${ctx.route?.pattern}`))
    hooks.on('http:beforeHandler', () => void fired.push('beforeHandler'))
    hooks.filter('http:response', (response) => {
      fired.push('response')
      return response
    })
    hooks.on('http:error', () => void fired.push('error'))
    assert.equal((await server.request('/h')).status, 200)
    assert.deepEqual(fired, ['request', 'routeMatched:/h', 'beforeHandler', 'response'])
  })

  it('fires http:error once for a thrown error, and swallows (and logs) listener errors', async () => {
    const server = await createTestServer({ register: (router) => router.get('/e', () => { throw new Error('x') }) })
    const hooks = httpHooks(server.app.hooks)
    const seen: unknown[] = []
    hooks.on('http:error', (error) => {
      seen.push(error)
      throw new Error('listener failed')
    })
    const response = await server.request('/e')
    assert.equal(response.status, 500)
    assert.equal(seen.length, 1)
    assert.ok(server.logs.lines.some((line) => String(line.msg).includes('http:error listener threw')))
  })

  it('http:request can short-circuit with a Response, skipping routing', async () => {
    const server = await createTestServer({ register: (router) => router.get('/never', () => 'handler') })
    const hooks = httpHooks(server.app.hooks)
    hooks.intercept('http:request', (ctx) => (ctx.url.pathname === '/maintenance' ? new Response('down', { status: 503 }) : undefined))
    const response = await server.request('/maintenance')
    assert.equal(response.status, 503)
    assert.equal(await response.text(), 'down')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await (await server.request('/never')).text(), 'handler')
  })

  it('http:beforeHandler can serve a cached response; http:response can replace the response', async () => {
    let handlerCalls = 0
    const server = await createTestServer({ register: (router) => router.get('/c', () => { handlerCalls++; return 'fresh' }) })
    const hooks = httpHooks(server.app.hooks)
    hooks.intercept('http:beforeHandler', () => new Response('cached'))
    hooks.filter('http:response', async (response) => new Response(`${response.status}:${await response.text()}`))
    assert.equal(await (await server.request('/c')).text(), '200:cached')
    assert.equal(handlerCalls, 0)
  })
})

describe('tracing channels', () => {
  it('a subscriber on diagnostics_channel alone receives start, end, asyncStart, asyncEnd', async () => {
    const server = await createTestServer({ register: (router) => router.get('/t', async () => 'ok') })
    const events: string[] = []
    const handlers = new Map<string, (message: unknown) => void>()
    for (const phase of ['start', 'end', 'asyncStart', 'asyncEnd', 'error']) {
      const handler = (message: unknown): void => {
        const ctx = message as { request?: Request; ctx?: { requestId: string } }
        assert.ok(ctx.request instanceof Request)
        events.push(phase)
      }
      handlers.set(phase, handler)
      subscribe(`tracing:factoria:http.request:${phase}`, handler)
    }
    try {
      await server.request('/t')
    } finally {
      for (const [phase, handler] of handlers) unsubscribe(`tracing:factoria:http.request:${phase}`, handler)
    }
    assert.deepEqual(events, ['start', 'end', 'asyncStart', 'asyncEnd'])
  })

  it('reports `error` for a failed (5xx) request, but not for a 4xx', async () => {
    const server = await createTestServer({ register: (router) => router.get('/boom', () => { throw new Error('x') }) })
    const events: string[] = []
    const handler = (): void => void events.push('error')
    subscribe('tracing:factoria:http.request:error', handler)
    try {
      await server.request('/boom')
      assert.equal(events.length, 1)
      await server.request('/missing')
      assert.equal(events.length, 1)
    } finally {
      unsubscribe('tracing:factoria:http.request:error', handler)
    }
  })
})

describe('route-scoped plugins', () => {
  it('fires a route-scoped plugin hook only for the group that enables it', async () => {
    const calls: string[] = []
    const audit = definePlugin({
      name: '@acme/audit',
      boot({ hooks }) {
        httpHooks(hooks).on('http:request', (ctx) => void calls.push(ctx.url.pathname))
      },
    })
    const global = definePlugin({
      name: '@acme/global',
      boot({ hooks }) {
        httpHooks(hooks).on('http:request', (ctx) => void calls.push(`global:${ctx.url.pathname}`))
      },
    })
    const server = await createTestServer({
      plugins: [{ plugin: audit(), scope: 'routes' }, global()],
      register: (router) => {
        router.group({ prefix: '/admin', plugins: [audit] }, (admin) => admin.get('/panel', () => 'panel'))
        router.get('/public', () => 'public')
      },
    })
    await server.request('/admin/panel')
    await server.request('/public')
    await server.request('/nowhere')
    assert.deepEqual(calls, ['/admin/panel', 'global:/admin/panel', 'global:/public', 'global:/nowhere'])
  })
})

describe('extend.context', () => {
  it('adds a lazy ctx.audit evaluated once per request', async () => {
    let created = 0
    const plugin = definePlugin({
      name: '@acme/audit-ctx',
      boot({ extend }) {
        extend.context('audit', () => {
          created++
          return { record: (action: string) => `recorded ${action}` }
        })
      },
    })
    const server = await createTestServer({
      plugins: [plugin()],
      register: (router) => {
        router.get('/a', (ctx) => {
          const audit = (ctx as unknown as { audit: { record(action: string): string } }).audit
          return `${audit.record('one')}, ${(ctx as unknown as { audit: { record(action: string): string } }).audit.record('two')}`
        })
        router.get('/none', () => 'untouched')
      },
    })
    await server.request('/none')
    assert.equal(created, 0, 'not evaluated until read')
    assert.equal(await (await server.request('/a')).text(), 'recorded one, recorded two')
    assert.equal(created, 1)
    await server.request('/a')
    assert.equal(created, 2)
  })

  it('rejects a name that collides with a built-in field', async () => {
    const plugin = definePlugin({ name: '@acme/bad', boot: ({ extend }) => extend.context('body', () => 1) })
    await assert.rejects(createTestServer({ plugins: [plugin()] }), { code: 'FCT_E025' })
  })
})

describe('route() and route types', () => {
  const register = (router: import('../src/index.ts').Router): void => {
    router.get('/users/:id', { name: 'users.show' }, () => 'x')
    router.get('/posts/:slug/comments/:id?', { name: 'comments.index' }, () => 'x')
    router.get('/files/*path', { name: 'files.show' }, () => 'x')
    router.get('/health', { name: 'health' }, () => 'ok')
    router.get('/anonymous', () => 'x')
  }

  it('builds paths, encoding values', async () => {
    const server = await createTestServer({ register })
    assert.equal(routeFrom(server.router, 'users.show', { id: 7 }), '/users/7')
    assert.equal(routeFrom(server.router, 'users.show', { id: 'a b/c' }), '/users/a%20b%2Fc')
    assert.equal(routeFrom(server.router, 'comments.index', { slug: 'hi' }), '/posts/hi/comments')
    assert.equal(routeFrom(server.router, 'comments.index', { slug: 'hi', id: 3 }), '/posts/hi/comments/3')
    assert.equal(routeFrom(server.router, 'files.show', { path: 'a b/c.txt' }), '/files/a%20b/c.txt')
    assert.equal(routeFrom(server.router, 'health'), '/health')
  })

  it('throws FCT_E051 for unknown names, missing and unknown params', async () => {
    const server = await createTestServer({ register })
    assert.throws(() => routeFrom(server.router, 'nope'), { code: 'FCT_E051' })
    assert.throws(() => routeFrom(server.router, 'users.show'), { code: 'FCT_E051' })
    assert.throws(() => routeFrom(server.router, 'users.show', { id: 1, extra: 2 }), { code: 'FCT_E051' })
  })

  it('route() uses the router bound in the current container scope, and throws FCT_E051 without one', async () => {
    const server = await createTestServer({ register })
    assert.throws(() => route('users.show', { id: 1 }), { code: 'FCT_E051' })
    assert.equal(server.app.container.run(() => route('users.show', { id: 7 })), '/users/7')
    const bare = await createTestServer()
    bare.app.container.swap('http.router', () => bare.router)
    assert.throws(() => bare.app.container.run(() => route('users.show', { id: 1 })), { code: 'FCT_E051' })
  })

  it('generates routes.d.ts for named routes only', async () => {
    const server = await createTestServer({ register })
    assert.equal(
      generateRouteTypes(server.router.list()),
      [
        '// Generated by `fct route:types`. Do not edit.',
        "declare module '@factoria-js/http' {",
        '  interface RouteRegistry {',
        "    'comments.index': { slug: string | number; id?: string | number }",
        "    'files.show': { path: string | number }",
        "    'health': {}",
        "    'users.show': { id: string | number }",
        '  }',
        '}',
        '',
        'export {}',
        '',
      ].join('\n'),
    )
  })
})
