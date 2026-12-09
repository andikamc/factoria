import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { FactoriaError, createApp, isFactoriaError } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'
import { schema } from '@factoria-js/validator'
import type { IdempotencyStore, Middleware } from '../src/index.ts'
import { createHttpKernel, http, idempotency, validateInput } from '../src/index.ts'

/** A minimal in-memory store with the cache contract's add/get/put/forget semantics. */
function memoryStore(): IdempotencyStore & { readonly size: () => number } {
  const map = new Map<string, unknown>()
  return {
    size: () => map.size,
    add: async (key, value) => {
      if (map.has(key)) return false
      map.set(key, structuredClone(value))
      return true
    },
    get: async (key) => structuredClone(map.get(key)),
    put: async (key, value) => void map.set(key, structuredClone(value)),
    forget: async (key) => map.delete(key),
  }
}

describe('deprecation headers', () => {
  it('acceptance: headers match the RFC 9745 / RFC 8594 formats', async () => {
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.get('/v1/users', { deprecated: { at: '2026-01-01T00:00:00Z', sunset: '2026-12-31T00:00:00Z', link: 'https://docs.example.com/migrate' } }, () => ({ ok: true }))
        router.get('/v2/users', () => ({ ok: true }))
      },
    })
    const response = await test.http.get('/v1/users')
    response.assertStatus(200)
    // RFC 9745 §2.1: Deprecation is a Structured Field Date, "@" + Unix seconds.
    assert.equal(response.headers.get('deprecation'), `@${Date.parse('2026-01-01T00:00:00Z') / 1000}`)
    // RFC 8594: Sunset is an HTTP-date (IMF-fixdate).
    assert.equal(response.headers.get('sunset'), 'Thu, 31 Dec 2026 00:00:00 GMT')
    assert.match(response.headers.get('sunset') ?? '', /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/)
    // RFC 9745 §3: a Link with rel="deprecation".
    assert.equal(response.headers.get('link'), '<https://docs.example.com/migrate>; rel="deprecation"; type="text/html"')
    assert.equal((await test.http.get('/v2/users')).headers.get('deprecation'), null)
  })

  it('keeps the deprecation headers on error answers of a matched route, but not on 404 or 405', async () => {
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.get('/old', { deprecated: { at: '2026-01-01T00:00:00Z', link: 'https://docs.example.com/migrate' } }, () => {
          throw new FactoriaError('FCT_E050', 'handler failed', { status: 500 })
        })
        router.get('/old-check', { deprecated: { at: '2026-01-01T00:00:00Z' }, query: schema.object({ n: schema.number() }) }, () => ({ ok: true }))
      },
    })
    const failed = await test.http.get('/old')
    assert.equal(failed.status, 500)
    assert.equal(failed.headers.get('deprecation'), `@${Date.parse('2026-01-01T00:00:00Z') / 1000}`)
    assert.equal(failed.headers.get('link'), '<https://docs.example.com/migrate>; rel="deprecation"; type="text/html"')
    const invalid = await test.http.get('/old-check?n=abc')
    invalid.assertProblem(422, 'FCT_E042')
    assert.equal(invalid.headers.get('deprecation'), `@${Date.parse('2026-01-01T00:00:00Z') / 1000}`)
    const missing = await test.http.get('/nope')
    missing.assertProblem(404, 'FCT_E040')
    assert.equal(missing.headers.get('deprecation'), null)
  })

  it('a group deprecation applies to its routes, and a route setting its own wins', async () => {
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.group({ deprecated: { at: '2026-01-01T00:00:00Z' } }, (inner) => {
          inner.get('/g/inherited', () => ({ ok: true }))
          inner.get('/g/own', { deprecated: { at: '2026-06-01T00:00:00Z' } }, () => ({ ok: true }))
        })
      },
    })
    assert.equal((await test.http.get('/g/inherited')).headers.get('deprecation'), `@${Date.parse('2026-01-01T00:00:00Z') / 1000}`)
    assert.equal((await test.http.get('/g/own')).headers.get('deprecation'), `@${Date.parse('2026-06-01T00:00:00Z') / 1000}`)
  })

  it('boot fails when sunset precedes at', async () => {
    const app = createApp({ name: 'dep', environment: 'test', debug: false, processEnv: {}, plugins: [http()] })
    await app.run()
    app.container.make('http.router').get('/x', { deprecated: { at: '2026-06-01T00:00:00Z', sunset: '2026-01-01T00:00:00Z' } }, () => 'x')
    await assert.rejects(() => createHttpKernel(app, {}), (error: unknown) => isFactoriaError(error) && /sunset/.test(error.message))
    await app.shutdown('done')
  })
})

describe('validateInput', () => {
  it('returns the parsed output, and throws FCT_E042 with #/<part> pointers on failure', async () => {
    const field = schema.object({ title: schema.string(), count: schema.number() })
    const parsed = (await validateInput(field, { title: 'a', count: 1, extra: true }, 'body')) as { title: string; count: number; extra?: boolean }
    assert.deepEqual({ ...parsed }, { title: 'a', count: 1 })
    await assert.rejects(validateInput(field, { title: 1 }, 'body'), (error: unknown) => {
      assert.ok(isFactoriaError(error))
      assert.equal(error.code, 'FCT_E042')
      assert.equal(error.status, 422)
      assert.ok(error.issues.some((issue) => issue.pointer.startsWith('#/body/title')), JSON.stringify(error.issues))
      return true
    })
  })
})

// The limit applies when the body is read, so each handler reads it.
const read = async ({ request }: { request: Request }) => (await request.text()).length

describe('group timeout and bodyLimit', () => {
  it('a group sets timeout and bodyLimit for its routes; an inner group and the route win', async () => {
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.group({ bodyLimit: 16 }, (outer) => {
          outer.post('/outer', async (ctx) => ({ bytes: await read(ctx) }))
          outer.group({ bodyLimit: 4096 }, (inner) => {
            inner.post('/inner', async (ctx) => ({ bytes: await read(ctx) }))
            inner.post('/own', { bodyLimit: 8 }, async (ctx) => ({ bytes: await read(ctx) }))
          })
        })
        router.group({ timeout: 50 }, (timed) => timed.get('/slow', () => new Promise<string>(() => {})))
      },
    })
    const body = 'x'.repeat(64)
    ;(await test.http.post('/outer', { body })).assertStatus(413)
    ;(await test.http.post('/inner', { body })).assertStatus(200)
    ;(await test.http.post('/own', { body })).assertStatus(413)
    ;(await test.http.get('/slow')).assertProblem(503, 'FCT_E044')
  })
})

describe('idempotency (@experimental)', () => {
  async function appWith(store: IdempotencyStore, counter: { runs: number }) {
    return createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.post('/payments', { idempotent: { store } }, async ({ response }) => {
          counter.runs++
          return response.created({ id: counter.runs })
        })
        router.post('/flaky', { idempotent: { store } }, async () => {
          counter.runs++
          return new Response('down', { status: 503 })
        })
      },
    })
  }

  it('acceptance: two identical POSTs with the same key run the handler once', async () => {
    const counter = { runs: 0 }
    await using test = await appWith(memoryStore(), counter)
    const headers = { 'idempotency-key': 'order-42', 'content-type': 'application/json' }
    const first = await test.http.post('/payments', { headers, body: '{"amount":100}' })
    const second = await test.http.post('/payments', { headers, body: '{"amount":100}' })
    assert.equal(counter.runs, 1, 'the handler ran once')
    first.assertStatus(201)
    second.assertStatus(201)
    assert.deepEqual(second.json(), first.json())
    assert.equal(second.headers.get('idempotent-replayed'), 'true')
  })

  it('a different body with the same key is 422, and no key runs normally', async () => {
    const counter = { runs: 0 }
    await using test = await appWith(memoryStore(), counter)
    await test.http.post('/payments', { headers: { 'idempotency-key': 'k1' }, body: 'a' })
    ;(await test.http.post('/payments', { headers: { 'idempotency-key': 'k1' }, body: 'b' })).assertProblem(422, 'FCT_E113')
    await test.http.post('/payments', { body: 'x' })
    await test.http.post('/payments', { body: 'x' })
    assert.equal(counter.runs, 3)
  })

  it('a 5xx is not stored, so a retry with the same key runs again', async () => {
    const counter = { runs: 0 }
    const store = memoryStore()
    await using test = await appWith(store, counter)
    await test.http.post('/flaky', { headers: { 'idempotency-key': 'r1' } })
    await test.http.post('/flaky', { headers: { 'idempotency-key': 'r1' } })
    assert.equal(counter.runs, 2)
    assert.equal(store.size(), 0)
  })

  it('a concurrent duplicate gets 409 while the first is still running', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => router.post('/slow', { idempotent: { store: memoryStore() } }, async () => {
        await gate
        return { ok: true }
      }),
    })
    const first = test.http.post('/slow', { headers: { 'idempotency-key': 'same' } })
    const second = await test.http.post('/slow', { headers: { 'idempotency-key': 'same' } })
    second.assertProblem(409, 'FCT_E112')
    release()
    ;(await first).assertStatus(200)
  })

  it('supports IdempotencyOptions.key for form fields', async () => {
    const store = memoryStore()
    let runs = 0
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.post(
          '/submit',
          {
            idempotent: {
              store,
              required: true,
              key: async (ctx) => {
                const form = await ctx.request.clone().formData()
                const value = form.get('_idempotency_key')
                return typeof value === 'string' && value !== '' ? value : undefined
              },
            },
          },
          async ({ request }) => {
            runs++
            const form = await request.formData()
            return { runs, item: form.get('item') }
          },
        )
      },
    })

    const headers = { 'content-type': 'application/x-www-form-urlencoded' }

    const first = await test.http.post('/submit', { headers, body: new URLSearchParams({ _idempotency_key: 'form-1', item: 'book' }).toString() })
    first.assertStatus(200)
    assert.deepEqual(first.json(), { runs: 1, item: 'book' })

    const replay = await test.http.post('/submit', { headers, body: new URLSearchParams({ _idempotency_key: 'form-1', item: 'book' }).toString() })
    replay.assertStatus(200)
    assert.equal(replay.headers.get('idempotent-replayed'), 'true')
    assert.deepEqual(replay.json(), { runs: 1, item: 'book' })

    ;(await test.http.post('/submit', { headers, body: new URLSearchParams({ _idempotency_key: 'form-1', item: 'pen' }).toString() })).assertProblem(422, 'FCT_E113')
    ;(await test.http.post('/submit', { headers, body: new URLSearchParams({ item: 'pen' }).toString() })).assertProblem(400, 'FCT_E048')
    assert.equal(runs, 1)
  })

  it('idempotency(store).run() handles claim, replay, conflict, in-flight and failure release', async () => {
    const store = memoryStore()
    const runner = idempotency(store, { scope: 'billing' })
    let runs = 0

    const first = await runner.run('inv-1', 'amount=100', async () => {
      runs++
      return { id: runs, paid: true }
    })
    const second = await runner.run('inv-1', 'amount=100', async () => {
      runs++
      return { id: runs, paid: true }
    })
    assert.deepEqual(first, { id: 1, paid: true })
    assert.deepEqual(second, { id: 1, paid: true })
    assert.equal(runs, 1)

    await assert.rejects(
      runner.run('inv-1', 'amount=200', async () => ({ id: 99, paid: false })),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E113',
    )

    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const pending = runner.run('inv-2', 'fp', async () => {
      await gate
      return 'done'
    })
    await assert.rejects(
      runner.run('inv-2', 'fp', async () => 'duplicate'),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E112',
    )
    release()
    assert.equal(await pending, 'done')

    await assert.rejects(
      runner.run('inv-3', 'fp', async () => {
        throw new Error('transient')
      }),
      { message: 'transient' },
    )
    const retried = await runner.run('inv-3', 'fp', async () => 'recovered')
    assert.equal(retried, 'recovered')
  })
})

describe('idempotency runs after route middleware', () => {
  // Identifies the caller by the x-user header; no header means the request is rejected.
  const whoAmI: Middleware = (ctx, next) => {
    const user = ctx.headers.get('x-user')
    if (user === null) return Promise.resolve(Response.json({ denied: true }, { status: 401 }))
    ctx.state.userId = user
    return next()
  }

  it('never replays a stored response to a caller that the middleware rejects', async () => {
    const counter = { runs: 0 }
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => router.post('/orders', { use: [whoAmI], idempotent: { store: memoryStore() } }, async ({ response }) => {
        counter.runs++
        return response.created({ id: counter.runs })
      }),
    })
    const headers = { 'idempotency-key': 'ord-1', 'content-type': 'application/json' }
    const body = '{"item":"book"}'
    ;(await test.http.post('/orders', { headers: { ...headers, 'x-user': 'ana' }, body })).assertStatus(201)
    ;(await test.http.post('/orders', { headers, body })).assertStatus(401)
    assert.equal(counter.runs, 1)
  })

  it('scope tied to the authenticated user keeps two users apart', async () => {
    const counter = { runs: 0 }
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => router.post('/orders', { use: [whoAmI], idempotent: { store: memoryStore(), scope: (ctx) => String(ctx.state.userId) } }, async ({ response }) => {
        counter.runs++
        return response.created({ id: counter.runs })
      }),
    })
    const headers = { 'idempotency-key': 'shared', 'content-type': 'application/json' }
    const body = '{"item":"book"}'
    const one = await test.http.post('/orders', { headers: { ...headers, 'x-user': 'user-1' }, body })
    const two = await test.http.post('/orders', { headers: { ...headers, 'x-user': 'user-2' }, body })
    one.assertStatus(201)
    two.assertStatus(201)
    assert.deepEqual(one.json(), { id: 1 })
    assert.deepEqual(two.json(), { id: 2 })
    assert.equal(two.headers.get('idempotent-replayed'), null)
    assert.equal(counter.runs, 2)
  })

  it('a 429 from middleware is not stored, so the same key runs once the limit clears', async () => {
    const counter = { runs: 0 }
    const limit = { on: true }
    const limiter: Middleware = (_ctx, next) => (limit.on ? Promise.resolve(Response.json({ error: 'slow down' }, { status: 429 })) : next())
    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => router.post('/charge', { use: [limiter], idempotent: { store: memoryStore() } }, async ({ response }) => {
        counter.runs++
        return response.created({ id: counter.runs })
      }),
    })
    const headers = { 'idempotency-key': 'chg-1' }
    ;(await test.http.post('/charge', { headers, body: 'x' })).assertStatus(429)
    limit.on = false
    ;(await test.http.post('/charge', { headers, body: 'x' })).assertStatus(201)
    assert.equal(counter.runs, 1)
  })
})
