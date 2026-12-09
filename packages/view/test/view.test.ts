import assert from 'node:assert/strict'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { describe, it } from 'node:test'
import { definePlugin } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { createViewRegistry, view } from '../src/index.ts'
import type { ViewEngine } from '../src/index.ts'

const echo = (label: string): ViewEngine => ({
  render: async (name, data) => `${label}:${name}:${JSON.stringify(data)}`,
})

const fakeEngine = definePlugin({
  name: 'fake-engine',
  requires: { plugins: ['@factoria-js/view'] },
  boot: ({ container }) => container.make('view.registry').register('fake', echo('fake')),
})

describe('registry', () => {
  it('the first engine is active; use() switches; unknown engines are FCT_E109', () => {
    const registry = createViewRegistry()
    assert.throws(() => registry.get(), { code: 'FCT_E109' })
    registry.register('a', echo('a'))
    registry.register('b', echo('b'))
    assert.equal(registry.active, 'a')
    assert.ok(registry.has('b'))
    assert.equal(registry.get('b'), registry.get('b'))
    registry.use('b')
    assert.equal(registry.active, 'b')
    assert.throws(() => registry.use('c'), { code: 'FCT_E109' })
    assert.throws(() => registry.get('c'), { code: 'FCT_E109' })
  })

  it('an engine named in the options is used even when registered later', () => {
    const registry = createViewRegistry('b')
    registry.register('a', echo('a'))
    assert.throws(() => registry.get(), { code: 'FCT_E109' })
    registry.register('b', echo('b'))
    assert.equal(registry.active, 'b')
    assert.ok(registry.get())
  })
})

/** An engine that calls the `greet` value from its data, the way a template calls a function in its scope. */
const callingEngine = definePlugin({
  name: 'calling-engine',
  requires: { plugins: ['@factoria-js/view'] },
  boot: ({ container }) =>
    container.make('view.registry').register('calling', {
      render: async (_name, data) => String((data['greet'] as () => string)()),
    }),
})

describe('view({ helpers })', () => {
  it('a helper function is callable from a template render', async () => {
    await using test = await createTestApp({
      plugins: [http(), view({ helpers: { greet: () => 'hi' } }), callingEngine()],
      routes: (router) => router.get('/', (ctx) => ctx.view.render('x')),
    })
    assert.equal((await test.http.get('/')).text, 'hi')
  })

  it('render data overrides a helper of the same name', async () => {
    await using test = await createTestApp({
      plugins: [http(), view({ helpers: { greet: () => 'helper' } }), callingEngine()],
      routes: (router) => router.get('/', (ctx) => ctx.view.render('x', { greet: () => 'render' })),
    })
    assert.equal((await test.http.get('/')).text, 'render')
  })

  it('shared data overrides a helper of the same name', async () => {
    await using test = await createTestApp({
      plugins: [http(), view({ helpers: { greet: () => 'helper' } }), callingEngine()],
      routes: (router) =>
        router.get('/', (ctx) => {
          ctx.view.share('greet', () => 'shared')
          return ctx.view.render('x')
        }),
    })
    assert.equal((await test.http.get('/')).text, 'shared')
  })

  it('a name reserved for a built-in helper is refused at setup with FCT_E024', async () => {
    await assert.rejects(
      createTestApp({ plugins: [http(), view({ helpers: { vite: () => '' } })], routes: () => {} }),
      { code: 'FCT_E024' },
    )
  })
})

/** An engine with fragments: `name#fragment` reports the fragment, its data and the request's CSP nonce. */
const fragmentEngine = definePlugin({
  name: 'fragment-engine',
  requires: { plugins: ['@factoria-js/view'] },
  boot: ({ container }) =>
    container.make('view.registry').register('frag', {
      render: async (name, data) => `${name}:${JSON.stringify(data)}`,
      renderFragment: async (name, fragment, data, ctx) => `${name}#${fragment}:${JSON.stringify(data)}:${String(ctx?.http?.state['cspNonce'])}`,
    }),
})

describe('name#fragment', () => {
  it('ctx.view.render("name#fragment") renders the fragment with the data and the request state', async () => {
    await using test = await createTestApp({
      plugins: [http(), view(), fragmentEngine()],
      routes: (router) =>
        router.get('/', (ctx) => {
          ctx.state['cspNonce'] = 'n1'
          return ctx.view.render('users/index#rows', { a: 1 })
        }),
    })
    assert.equal((await test.http.get('/')).text, 'users/index#rows:{"a":1}:n1')
  })

  it('an engine without fragments is FCT_E109 for name#fragment, and whole views still render', async () => {
    await using test = await createTestApp({
      plugins: [http(), view(), fakeEngine()],
      routes: (router) => {
        router.get('/fragment', (ctx) => ctx.view.render('home#rows'))
        router.get('/view', (ctx) => ctx.view.render('home', {}))
      },
    })
    ;(await test.http.get('/fragment')).assertProblem(500, 'FCT_E109')
    assert.equal((await test.http.get('/view')).text, 'fake:home:{}')
  })
})

describe('ctx.view', () => {
  it('renders text/html with the active engine, merging shared data under the render data', async () => {
    await using test = await createTestApp({
      plugins: [
        http(),
        view(),
        fakeEngine(),
      ],
      routes: (router) => {
        router.get('/page', async (ctx) => {
          ctx.view.share('user', 'ann')
          ctx.view.share('title', 'shared')
          return ctx.view.render('home', { title: 'own' }, { status: 201, headers: { 'x-extra': '1' } })
        })
        router.get('/other', (ctx) => ctx.view.render('home', {}))
        router.get('/bad-share', async (ctx) => {
          ctx.view.share('__proto__', 1)
          return ctx.view.render('home')
        })
      },
    })
    const response = await test.http.get('/page')
    response.assertStatus(201)
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(response.headers.get('x-extra'), '1')
    assert.equal(response.text, 'fake:home:{"user":"ann","title":"own"}')
    // Shared data is per request.
    assert.equal((await test.http.get('/other')).text, 'fake:home:{}')
    ;(await test.http.get('/bad-share')).assertProblem(500, 'FCT_E109')
  })

  it('without an engine, render() is FCT_E109', async () => {
    await using test = await createTestApp({ plugins: [http(), view()], routes: (router) => router.get('/', (ctx) => ctx.view.render('x')) })
    ;(await test.http.get('/')).assertProblem(500, 'FCT_E109')
  })

  it('publishes a span on factoria:view.render', async () => {
    const events: string[] = []
    const onStart = (message: unknown): void => {
      events.push(JSON.stringify(message))
    }
    subscribe('tracing:factoria:view.render:start', onStart)
    try {
      await using test = await createTestApp({
        plugins: [
          http(),
          view({ engine: 'fake' }),
        fakeEngine(),
        ],
        routes: (router) => router.get('/', (ctx) => ctx.view.render('traced')),
      })
      ;(await test.http.get('/')).assertStatus(200)
    } finally {
      unsubscribe('tracing:factoria:view.render:start', onStart)
    }
    assert.deepEqual(events, ['{"name":"traced","engine":"fake"}'])
  })
})
