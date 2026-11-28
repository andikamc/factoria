import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp } from '@factoria-js/testing'
import { classifyDevice, hashSessionId, memorySessionStore, session } from '../src/index.ts'
import type { DeviceLimitOptions, SessionRecord, SessionStore } from '../src/index.ts'

const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148'
const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15'
const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

/** A store that records every key and value, to prove no raw session id is ever stored as data. */
function recordingStore(inner: SessionStore): SessionStore & { readonly records: Map<string, SessionRecord> } {
  const records = new Map<string, SessionRecord>()
  return {
    records,
    read: (id) => inner.read(id),
    write: async (id, record) => {
      records.set(id, record)
      await inner.write(id, record)
    },
    destroy: (id) => inner.destroy(id),
    update: (id, merge) =>
      inner.update!(id, (current) => {
        const next = merge(current)
        if (next !== undefined) records.set(id, next)
        return next
      }),
  }
}

interface Clock {
  at: number
}

async function appWith(deviceLimit: DeviceLimitOptions, options: { readonly store?: SessionStore; readonly withDatabase?: boolean; readonly clock?: Clock } = {}): Promise<TestApp> {
  const clock = options.clock ?? { at: Date.now() }
  return createTestApp({
    plugins: [
      http(),
      ...(options.withDatabase === true ? [database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))] : []),
      session({ store: options.store ?? (options.withDatabase === true ? 'database' : 'memory'), deviceLimit, now: () => clock.at, idleTimeoutMs: 24 * 3600_000 }),
    ],
    routes: (router) => {
      router.post('/login', { use: ['session'] }, async ({ session: s, request }) => {
        const user = new URL(request.url).searchParams.get('user') ?? '1'
        await s.regenerate()
        const claim = await s.claimDevice?.(user)
        s.put('user', user)
        return { claim: claim ?? null }
      })
      router.get('/me', { use: ['session'] }, ({ session: s }) => ({ user: s.get('user') ?? null }))
      router.post('/logout', { use: ['session'] }, async ({ session: s }) => {
        await s.invalidate()
        return { ok: true }
      })
    },
  })
}

async function login(app: TestApp, userAgent: string, user = '1'): Promise<{ status: number; cookie: string; body: unknown }> {
  const response = await app.http.post(`/login?user=${user}`, { headers: { 'user-agent': userAgent } })
  return { status: response.status, cookie: cookieOf(response.headers.get('set-cookie')), body: response.json() }
}

const me = async (app: TestApp, cookie: string): Promise<unknown> => ((await app.http.get('/me', { headers: { cookie } })).json() as { user: unknown }).user

describe('device-session limits', () => {
  it('classifies phones and tablets as mobile, everything else as web', () => {
    assert.equal(classifyDevice(new Request('http://x', { headers: { 'user-agent': PHONE } })), 'mobile')
    assert.equal(classifyDevice(new Request('http://x', { headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 15)' } })), 'mobile')
    assert.equal(classifyDevice(new Request('http://x', { headers: { 'user-agent': DESKTOP } })), 'web')
    assert.equal(classifyDevice(new Request('http://x')), 'web')
  })

  it('enforce: limits each kind separately; over the limit is FCT_E131 (409) and the session stays signed out', async () => {
    await using app = await appWith({ limits: { web: 2, mobile: 1 } })
    assert.equal((await login(app, DESKTOP)).status, 200)
    assert.equal((await login(app, DESKTOP)).status, 200)
    assert.equal((await login(app, PHONE)).status, 200)
    const third = await app.http.post('/login?user=1', { headers: { 'user-agent': DESKTOP } })
    third.assertProblem(409, 'FCT_E131')
    ;(await app.http.post('/login?user=1', { headers: { 'user-agent': PHONE } })).assertProblem(409, 'FCT_E131')
    // Another user has their own slots.
    assert.equal((await login(app, PHONE, '2')).status, 200)
  })

  it('signing in again on the same device keeps its slot', async () => {
    await using app = await appWith({ limits: { web: 1 } })
    const first = await login(app, DESKTOP)
    const again = await app.http.post('/login?user=1', { headers: { 'user-agent': DESKTOP, cookie: first.cookie } })
    assert.equal(again.status, 200)
  })

  it('monitor: allows the sign-in and reports overLimit', async () => {
    await using app = await appWith({ limits: { web: 1 }, mode: 'monitor' })
    await login(app, DESKTOP)
    const over = await login(app, DESKTOP)
    assert.equal(over.status, 200)
    assert.deepEqual((over.body as { claim: unknown }).claim, { kind: 'web', active: 2, evicted: 0, overLimit: true })
  })

  it('off: no limit and no slot records', async () => {
    const store = recordingStore(memorySessionStore())
    await using app = await appWith({ limits: { web: 1 }, mode: 'off' }, { store })
    for (let i = 0; i < 3; i++) assert.equal((await login(app, DESKTOP)).status, 200)
    assert.equal([...store.records.keys()].filter((key) => key.startsWith('devices:')).length, 0)
  })

  it("evict: 'oldest' signs out the oldest session of that kind only", async () => {
    const clock = { at: Date.now() }
    await using app = await appWith({ limits: { web: 2, mobile: 1 }, evict: 'oldest' }, { clock })
    const oldest = await login(app, DESKTOP)
    clock.at += 1000
    const middle = await login(app, DESKTOP)
    clock.at += 1000
    const phone = await login(app, PHONE)
    clock.at += 1000
    const newest = await login(app, DESKTOP)
    assert.equal(newest.status, 200)
    assert.deepEqual((newest.body as { claim: unknown }).claim, { kind: 'web', active: 2, evicted: 1, overLimit: false })
    assert.equal(await me(app, oldest.cookie), null, 'the oldest web session is signed out')
    assert.equal(await me(app, middle.cookie), '1')
    assert.equal(await me(app, newest.cookie), '1')
    assert.equal(await me(app, phone.cookie), '1', 'other kinds are untouched')
  })

  it('an idle slot frees itself after idleMs', async () => {
    const clock = { at: Date.now() }
    await using app = await appWith({ limits: { web: 1 }, idleMs: 60_000 }, { clock })
    await login(app, DESKTOP)
    ;(await app.http.post('/login?user=1', { headers: { 'user-agent': DESKTOP } })).assertProblem(409, 'FCT_E131')
    clock.at += 60_001
    assert.equal((await login(app, DESKTOP)).status, 200)
  })

  it('signing out frees the slot at once', async () => {
    await using app = await appWith({ limits: { web: 1 } })
    const first = await login(app, DESKTOP)
    await app.http.post('/logout', { headers: { cookie: first.cookie } })
    assert.equal((await login(app, DESKTOP)).status, 200)
  })

  it('stores only hashes of session ids', async () => {
    const store = recordingStore(memorySessionStore())
    await using app = await appWith({ limits: { web: 3 } }, { store })
    const cookies = [await login(app, DESKTOP), await login(app, DESKTOP)].map((entry) => entry.cookie.split('=')[1]!)
    const slots = [...store.records.entries()].filter(([key]) => key.startsWith('devices:'))
    assert.equal(slots.length, 1)
    const text = JSON.stringify(slots)
    for (const id of cookies) {
      assert.ok(!text.includes(id), 'a raw session id was stored')
      assert.ok(text.includes(hashSessionId(id)), 'the slot holds the hash')
    }
    // The record key does not carry the user id either.
    assert.ok(!slots[0]![0].includes(':1'))
  })

  for (const backend of ['memory', 'database'] as const) {
    it(`concurrent sign-ins never exceed the limit (${backend} store)`, async () => {
      await using app = await appWith({ limits: { web: 2, mobile: 1 } }, { withDatabase: backend === 'database' })
      const attempts = await Promise.all([
        ...Array.from({ length: 8 }, () => app.http.post('/login?user=9', { headers: { 'user-agent': DESKTOP } })),
        ...Array.from({ length: 6 }, () => app.http.post('/login?user=9', { headers: { 'user-agent': PHONE } })),
      ])
      const web = attempts.slice(0, 8)
      const mobile = attempts.slice(8)
      assert.equal(web.filter((response) => response.status === 200).length, 2)
      assert.equal(mobile.filter((response) => response.status === 200).length, 1)
      for (const response of attempts) assert.ok(response.status === 200 || response.status === 409, String(response.status))
    })
  }
})
