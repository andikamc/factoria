import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { database } from '@factoria-js/database'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp, TestResponse } from '@factoria-js/testing'
import { databaseSessionStore, memorySessionStore, session } from '../src/index.ts'
import type { SessionOptions, SessionRecord, SessionStore } from '../src/index.ts'

const dbConfig = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })

interface Gate {
  readonly entered: PromiseWithResolvers<void>
  readonly release: PromiseWithResolvers<void>
}
const gates = new Map<string, Gate>()
/** A named gate: `/hold` resolves `entered` once its session is loaded, then waits for `release`. */
function gate(name: string): Gate {
  let found = gates.get(name)
  if (found === undefined) {
    found = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    gates.set(name, found)
  }
  return found
}

async function appWith(options: SessionOptions, withDatabase = false): Promise<TestApp> {
  return createTestApp({
    plugins: [http(), ...(withDatabase ? [database(dbConfig)] : []), session(options)],
    routes: (router) => {
      router.get('/count', { use: ['session'] }, ({ session: s }) => {
        const next = s.get<number>('count', 0) + 1
        s.put('count', next)
        return { count: next, id: s.id }
      })
      router.get('/peek', { use: ['session'] }, ({ session: s }) => ({ count: s.get('count', null), id: s.id, isNew: s.isNew }))
      router.get('/noop', { use: ['session'] }, ({ session: s }) => ({ id: s.id }))
      router.post('/login', { use: ['session'] }, async ({ session: s }) => {
        s.put('user', 7)
        await s.regenerate()
        return { id: s.id }
      })
      router.post('/logout', { use: ['session'] }, async ({ session: s }) => {
        await s.invalidate()
        return { ok: true }
      })
      router.post('/flash', { use: ['session'] }, ({ session: s }) => {
        s.flash('notice', 'saved')
        return { ok: true }
      })
      router.get('/all', { use: ['session'] }, ({ session: s }) => s.all())
      router.get('/pull', { use: ['session'] }, ({ session: s, request }) => {
        const key = new URL(request.url).searchParams.get('key') ?? ''
        return { value: s.pull?.(key) ?? null }
      })
      router.get('/bare', ({ session: s }) => ({ id: s.id }))
      // Waits on a gate the test releases, then applies `put=key:value`, `forget=key`, `flash=key:value`, `op=…`.
      router.post('/hold', { use: ['session'] }, async ({ session: s, request }) => {
        const query = new URL(request.url).searchParams
        const held = gate(query.get('gate') ?? '')
        held.entered.resolve()
        await held.release.promise
        for (const pair of query.getAll('put')) s.put(pair.split(':')[0] ?? '', pair.split(':')[1])
        for (const key of query.getAll('forget')) s.forget(key)
        for (const pair of query.getAll('flash')) s.flash(pair.split(':')[0] ?? '', pair.split(':')[1])
        if (query.get('op') === 'regenerate') await s.regenerate()
        if (query.get('op') === 'invalidate') await s.invalidate()
        return { id: s.id }
      })
    },
  })
}

/** `name=value` pair to send back, from a Set-Cookie header. */
const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

describe('session cookie defaults', () => {
  it('sets Secure, HttpOnly and SameSite=Lax by default', async () => {
    await using test = await appWith({ store: 'memory' })
    const response = await test.http.get('/count')
    const header = response.headers.get('set-cookie') ?? ''
    assert.match(header, /^fct_session=[A-Za-z0-9_-]{43};/)
    assert.match(header, /; Secure/)
    assert.match(header, /; HttpOnly/)
    assert.match(header, /; SameSite=Lax/)
    assert.match(header, /; Path=\//)
    assert.match(header, /; Max-Age=7200/)
  })

  it('honours cookie options', async () => {
    await using test = await appWith({ store: 'memory', cookie: { name: 'sid', secure: false, sameSite: 'Strict', path: '/app', maxAgeMs: 60_000 } })
    const header = (await test.http.get('/count')).headers.get('set-cookie') ?? ''
    assert.match(header, /^sid=/)
    assert.doesNotMatch(header, /Secure/)
    assert.match(header, /SameSite=Strict/)
    assert.match(header, /Path=\/app/)
    assert.match(header, /Max-Age=60/)
  })

  it('sets no cookie when the session was not written', async () => {
    await using test = await appWith({ store: 'memory' })
    assert.equal((await test.http.get('/noop')).headers.get('set-cookie'), null)
  })

  it('rejects an invalid configuration at boot', async () => {
    await assert.rejects(appWith({ store: 'memory', cookie: { sameSite: 'None', secure: false } }), /SameSite=None session cookie must also be Secure/)
  })
})

for (const kind of ['memory', 'database'] as const) {
  describe(`session behaviour (${kind} store)`, () => {
    it('persists data across requests', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      const first = await test.http.get('/count')
      const cookie = cookieOf(first.headers.get('set-cookie'))
      const second = await test.http.get('/count', { headers: { cookie } })
      const third = await test.http.get('/count', { headers: { cookie } })
      assert.deepEqual([first.json<{ count: number }>().count, second.json<{ count: number }>().count, third.json<{ count: number }>().count], [1, 2, 3])
      assert.equal(second.json<{ id: string }>().id, first.json<{ id: string }>().id)
    })

    it('regenerate() changes the id on login, keeps the data and kills the old id', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      const anonymous = await test.http.get('/count')
      const oldCookie = cookieOf(anonymous.headers.get('set-cookie'))
      const login = await test.http.post('/login', { headers: { cookie: oldCookie } })
      const newCookie = cookieOf(login.headers.get('set-cookie'))
      assert.notEqual(newCookie, '')
      assert.notEqual(newCookie, oldCookie)
      assert.equal(login.json<{ id: string }>().id, newCookie.split('=')[1])
      const kept = await test.http.get('/all', { headers: { cookie: newCookie } })
      assert.deepEqual(kept.json(), { count: 1, user: 7 })
      const stale = await test.http.get('/peek', { headers: { cookie: oldCookie } })
      assert.equal(stale.json<{ isNew: boolean }>().isNew, true)
      assert.equal(stale.json<{ count: unknown }>().count, null)
    })

    it('invalidate() deletes the data and clears the cookie', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      const cookie = cookieOf((await test.http.get('/count')).headers.get('set-cookie'))
      const out = await test.http.post('/logout', { headers: { cookie } })
      assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/)
      const after = await test.http.get('/peek', { headers: { cookie } })
      assert.equal(after.json<{ isNew: boolean }>().isNew, true)
      assert.equal(after.json<{ count: unknown }>().count, null)
    })

    it('shows flash data on the next request only', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      const set = await test.http.post('/flash')
      const cookie = cookieOf(set.headers.get('set-cookie'))
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { notice: 'saved' })
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), {})
    })

    it('pull() reads a value once and then it is gone', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      const cookie = await seeded(test)
      assert.deepEqual((await test.http.get('/pull?key=count', { headers: { cookie } })).json(), { value: 1 })
      assert.deepEqual((await test.http.get('/pull?key=count', { headers: { cookie } })).json(), { value: null })
    })

    it('pull() of a flashed value returns it on the next request and leaves nothing behind', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      const cookie = cookieOf((await test.http.post('/flash')).headers.get('set-cookie'))
      assert.deepEqual((await test.http.get('/pull?key=notice', { headers: { cookie } })).json(), { value: 'saved' })
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), {})
    })

    it('pull() of a missing key gives undefined', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      const cookie = await seeded(test)
      assert.deepEqual((await test.http.get('/pull?key=absent', { headers: { cookie } })).json(), { value: null })
    })

    it('ignores malformed and unknown ids', async () => {
      await using test = await appWith({ store: kind }, kind === 'database')
      for (const value of ['x', "'; drop table factoria_sessions;--", 'A'.repeat(43), 'A'.repeat(200)]) {
        const response = await test.http.get('/peek', { headers: { cookie: `fct_session=${value}` } })
        assert.equal(response.json<{ isNew: boolean }>().isNew, true)
        assert.notEqual(response.json<{ id: string }>().id, value)
      }
    })
  })
}

/** A third-party style store: read/write/destroy only, so the middleware merges without atomicity. */
function plainStore(): SessionStore {
  const inner = memorySessionStore()
  return { read: (id) => inner.read(id), write: (id, record) => inner.write(id, record), destroy: (id) => inner.destroy(id) }
}

const overlapKinds = [
  { name: 'memory', options: (): SessionOptions => ({ store: 'memory' }), withDatabase: false },
  { name: 'database (SQLite)', options: (): SessionOptions => ({ store: 'database' }), withDatabase: true },
  { name: 'custom store without update()', options: (): SessionOptions => ({ store: plainStore() }), withDatabase: false },
] as const

/** A session with `count: 1`; returns its cookie. */
const seeded = async (test: TestApp): Promise<string> => cookieOf((await test.http.get('/count')).headers.get('set-cookie'))

/** A merge that adds `key: true`; with `create`, also starts a record that does not exist yet. */
const addKey = (key: string, create: boolean, count: { calls: number }) => (current: SessionRecord | undefined): SessionRecord | undefined => {
  count.calls++
  if (current === undefined && !create) return undefined
  return { data: { d: { ...(current?.data.d as object | undefined), [key]: true } }, expiresAt: 1000 }
}

for (const kind of overlapKinds) {
  describe(`overlapping requests on one session (${kind.name})`, () => {
    let run = 0
    /**
     * Starts `first` and `second` on the same cookie, waits until both have loaded the session, then lets
     * `first` finish and save before `second` does.
     */
    async function overlap(test: TestApp, cookie: string, first: string, second: string): Promise<[TestResponse, TestResponse]> {
      run++
      const [a, b] = [`${kind.name}-${run}-a`, `${kind.name}-${run}-b`]
      const pendingA = test.http.post(`/hold?gate=${a}&${first}`, { headers: { cookie } })
      const pendingB = test.http.post(`/hold?gate=${b}&${second}`, { headers: { cookie } })
      await Promise.all([gate(a).entered.promise, gate(b).entered.promise])
      gate(a).release.resolve()
      const responseA = await pendingA
      gate(b).release.resolve()
      return [responseA, await pendingB]
    }

    it('keeps both changes when the requests set different keys', async () => {
      await using test = await appWith(kind.options(), kind.withDatabase)
      const cookie = await seeded(test)
      await overlap(test, cookie, 'put=cart:apple', 'put=theme:dark')
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { count: 1, cart: 'apple', theme: 'dark' })
    })

    it('the later save wins when both set the same key', async () => {
      await using test = await appWith(kind.options(), kind.withDatabase)
      const cookie = await seeded(test)
      await overlap(test, cookie, 'put=theme:light', 'put=theme:dark')
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { count: 1, theme: 'dark' })
    })

    it('a key one request forgets stays gone while the other sets another key', async () => {
      await using test = await appWith(kind.options(), kind.withDatabase)
      const cookie = await seeded(test)
      await overlap(test, cookie, 'forget=count', 'put=y:2')
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { y: '2' })
    })

    it('regenerate() in one request is not undone by the other', async () => {
      await using test = await appWith(kind.options(), kind.withDatabase)
      const oldCookie = await seeded(test)
      const [login, other] = await overlap(test, oldCookie, 'put=user:7&op=regenerate', 'put=theme:dark')
      const newCookie = cookieOf(login.headers.get('set-cookie'))
      assert.notEqual(newCookie, oldCookie)
      assert.equal(other.headers.get('set-cookie'), null, 'the old id is not saved again')
      assert.deepEqual((await test.http.get('/all', { headers: { cookie: newCookie } })).json(), { count: 1, user: '7' })
      assert.equal((await test.http.get('/peek', { headers: { cookie: oldCookie } })).json<{ isNew: boolean }>().isNew, true)
    })

    it('invalidate() in one request is not undone by the other', async () => {
      await using test = await appWith(kind.options(), kind.withDatabase)
      const cookie = await seeded(test)
      const [logout, other] = await overlap(test, cookie, 'op=invalidate', 'put=theme:dark')
      assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/)
      assert.equal(other.headers.get('set-cookie'), null)
      const after = await test.http.get('/peek', { headers: { cookie } })
      assert.equal(after.json<{ isNew: boolean }>().isNew, true)
      assert.equal(after.json<{ count: unknown }>().count, null)
    })

    it('spends the flash both requests read, and keeps a flash set meanwhile', async () => {
      await using test = await appWith(kind.options(), kind.withDatabase)
      const cookie = cookieOf((await test.http.post('/flash')).headers.get('set-cookie'))
      // The second request flashes `notice` again and saves first; the first request then spends only the old value.
      await overlap(test, cookie, 'flash=notice:again', 'put=a:1')
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { a: '1', notice: 'again' })
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { a: '1' })
    })

    it('keeps a flash set meanwhile even when it has the same value as the one read', async () => {
      await using test = await appWith(kind.options(), kind.withDatabase)
      const cookie = cookieOf((await test.http.post('/flash')).headers.get('set-cookie'))
      // Same as above, but the new flash is identical to the spent one (`notice: saved`): it must still survive.
      await overlap(test, cookie, 'flash=notice:saved', 'put=a:1')
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { a: '1', notice: 'saved' })
      assert.deepEqual((await test.http.get('/all', { headers: { cookie } })).json(), { a: '1' })
    })
  })
}

describe('SessionStore.update()', () => {
  const stores = [
    { name: 'memory', open: async (): Promise<{ store: SessionStore; [Symbol.asyncDispose](): Promise<void> }> => ({ store: memorySessionStore(), [Symbol.asyncDispose]: () => Promise.resolve() }) },
    {
      name: 'database (SQLite)',
      open: async (): Promise<{ store: SessionStore; [Symbol.asyncDispose](): Promise<void> }> => {
        const db = createDatabaseManager(dbConfig)
        return { store: databaseSessionStore(() => db), [Symbol.asyncDispose]: () => db.close() }
      },
    },
  ]
  for (const { name, open } of stores) {
    it(`two racing updates of one id both land (${name})`, async () => {
      await using opened = await open()
      const { store } = opened
      await store.write('s', { data: { d: { n: 0 } }, expiresAt: 1000 })
      const count = { calls: 0 }
      await Promise.all([store.update?.('s', addKey('a', false, count)), store.update?.('s', addKey('b', false, count))])
      assert.deepEqual((await store.read('s'))?.data, { d: { n: 0, a: true, b: true } })
      if (name !== 'memory') assert.ok(count.calls >= 3, `the loser of the compare-and-set merges again (merge ran ${count.calls} times)`)
    })

    it(`two racing updates of a missing id both land (${name})`, async () => {
      await using opened = await open()
      const { store } = opened
      const count = { calls: 0 }
      await Promise.all([store.update?.('t', addKey('a', true, count)), store.update?.('t', addKey('b', true, count))])
      assert.deepEqual((await store.read('t'))?.data, { d: { a: true, b: true } })
    })

    it(`25 concurrent updates of one id all land (${name})`, async () => {
      await using opened = await open()
      const { store } = opened
      await store.write('c', { data: { d: { n: 0 } }, expiresAt: 1000 })
      const count = { calls: 0 }
      const keys = Array.from({ length: 25 }, (_, index) => `k${index}`)
      const results = await Promise.allSettled(keys.map((key) => store.update?.('c', addKey(key, false, count))))
      assert.deepEqual(results.filter((result) => result.status === 'rejected'), [], 'no update gives up with FCT_E090')
      assert.deepEqual((await store.read('c'))?.data, { d: { n: 0, ...Object.fromEntries(keys.map((key) => [key, true])) } })
    })

    it(`a merge that returns undefined writes nothing (${name})`, async () => {
      await using opened = await open()
      await opened.store.update?.('u', () => undefined)
      assert.equal(await opened.store.read('u'), undefined)
    })
  }
})

describe('expiry', () => {
  it('expires a session after the idle timeout without sleeping', async () => {
    let clock = 1_000_000
    await using test = await appWith({ store: 'memory', idleTimeoutMs: 60_000, now: () => clock })
    const cookie = cookieOf((await test.http.get('/count')).headers.get('set-cookie'))
    clock += 59_000
    assert.equal((await test.http.get('/peek', { headers: { cookie } })).json<{ count: number }>().count, 1)
    clock += 61_000
    const expired = await test.http.get('/peek', { headers: { cookie } })
    assert.equal(expired.json<{ isNew: boolean }>().isNew, true)
    assert.equal(expired.json<{ count: unknown }>().count, null)
  })

  it('slides the idle timeout while the session is used', async () => {
    let clock = 1_000_000
    await using test = await appWith({ store: 'memory', idleTimeoutMs: 60_000, now: () => clock })
    let cookie = cookieOf((await test.http.get('/count')).headers.get('set-cookie'))
    for (let step = 0; step < 4; step++) {
      clock += 40_000
      const response = await test.http.get('/count', { headers: { cookie } })
      cookie = cookieOf(response.headers.get('set-cookie')) || cookie
      assert.equal(response.json<{ count: number }>().count, step + 2)
    }
  })

  it('a burst of read-only requests after half the idle timeout all succeed and refresh the row (database store)', async () => {
    let clock = 3_000_000
    await using test = await appWith({ store: 'database', idleTimeoutMs: 60_000, now: () => clock }, true)
    const cookie = cookieOf((await test.http.get('/count')).headers.get('set-cookie'))
    const db = test.app.container.make('db')
    const before = Number((await db.from('factoria_sessions').first())?.expires_at)
    clock += 40_000
    const responses = await Promise.all(Array.from({ length: 20 }, () => test.http.get('/peek', { headers: { cookie } })))
    assert.deepEqual(responses.map((response) => response.status), Array.from({ length: 20 }, () => 200), 'no request fails with FCT_E090')
    for (const response of responses) assert.equal(response.json<{ count: number }>().count, 1)
    assert.ok(responses.some((response) => response.headers.get('set-cookie') !== null), 'at least one request refreshed the cookie')
    const after = Number((await db.from('factoria_sessions').first())?.expires_at)
    assert.ok(after >= clock + 60_000 && after > before, `expires_at moved forward (${before} → ${after})`)
  })

  it('the database store drops expired rows', async () => {
    let clock = 5_000_000
    await using test = await appWith({ store: 'database', idleTimeoutMs: 10_000, now: () => clock }, true)
    const cookie = cookieOf((await test.http.get('/count')).headers.get('set-cookie'))
    clock += 20_000
    assert.equal((await test.http.get('/peek', { headers: { cookie } })).json<{ isNew: boolean }>().isNew, true)
    const db = test.app.container.make('db')
    assert.equal(await db.from('factoria_sessions').count(), 0)
  })
})

describe('misuse and stores', () => {
  it('ctx.session without the middleware is FCT_E090', async () => {
    await using test = await appWith({ store: 'memory' })
    ;(await test.http.get('/bare')).assertProblem(500, 'FCT_E090')
  })

  it('stores round-trip a record and reject an unsafe table name', async () => {
    const store = memorySessionStore()
    await store.write('a', { data: { d: { x: 1 } }, expiresAt: 9 })
    assert.deepEqual(await store.read('a'), { data: { d: { x: 1 } }, expiresAt: 9 })
    await store.destroy('a')
    assert.equal(await store.read('a'), undefined)
    assert.throws(() => databaseSessionStore(() => { throw new Error('unused') }, { table: 'x; drop table y' }), { code: 'FCT_E090' })
  })
})
