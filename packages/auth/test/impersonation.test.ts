import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { currentActor, definePlugin } from '@factoria-js/core'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { memorySessionStore, session } from '@factoria-js/session'
import type { SessionRecord, SessionStore } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp } from '@factoria-js/testing'
import { auth, sessionGuard, tokenGuard } from '../src/index.ts'
import type { AuthUser, ImpersonatingSessionGuard, ImpersonationEvent, UserProvider } from '../src/index.ts'

interface User extends AuthUser {
  readonly id: number
  readonly name: string
  readonly role: 'admin' | 'support' | 'member'
  password: string
}

const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

async function setup(options: { readonly deviceLimit?: boolean } = {}) {
  const users = new Map<number, User>([
    [1, { id: 1, name: 'admin', role: 'admin', password: 'hash-a' }],
    [2, { id: 2, name: 'support', role: 'support', password: 'hash-s' }],
    [3, { id: 3, name: 'member', role: 'member', password: 'hash-m' }],
    [4, { id: 4, name: 'other-admin', role: 'admin', password: 'hash-o' }],
  ])
  const provider: UserProvider<User> = { findById: async (id) => users.get(Number(id)) }
  const abilities = (user: User): readonly string[] => (user.role === 'admin' ? ['impersonate', 'billing'] : user.role === 'support' ? ['tickets'] : [])
  const web: ImpersonatingSessionGuard<User> = sessionGuard({ provider, abilities })
  const api = tokenGuard({ provider })
  const events: { name: string; event: ImpersonationEvent; actor: unknown }[] = []
  // Every record the session store keeps, to inspect what impersonation writes.
  const inner = memorySessionStore()
  const stored = new Map<string, SessionRecord>()
  const store: SessionStore = {
    read: (id) => inner.read(id),
    write: async (id, record) => {
      stored.set(id, record)
      await inner.write(id, record)
    },
    destroy: async (id) => {
      stored.delete(id)
      await inner.destroy(id)
    },
    update: (id, merge) =>
      inner.update!(id, (current) => {
        const next = merge(current)
        if (next !== undefined) stored.set(id, next)
        return next
      }),
  }
  const recorder = definePlugin({
    name: 'recorder',
    boot({ hooks }) {
      hooks.on('auth:impersonation-started', (event) => void events.push({ name: 'started', event, actor: currentActor()?.id }))
      hooks.on('auth:impersonation-stopped', (event) => void events.push({ name: 'stopped', event, actor: currentActor()?.id }))
    },
  })
  const test: TestApp = await createTestApp({
    plugins: [
      http(),
      database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })),
      session({ store, ...(options.deviceLimit === true ? { deviceLimit: { limits: { web: 1, mobile: 1 } } } : {}) }),
      auth({ guards: { web, api }, default: 'web' }),
      recorder(),
    ],
    routes: (router) => {
      router.post('/login/:id', { use: ['session'] }, async (ctx) => {
        await web.login(ctx, users.get(Number(ctx.params.id))!)
        return { ok: true }
      })
      router.get('/me', { use: ['session', 'auth'] }, (ctx) => ({
        user: ctx.auth.user.id,
        impersonator: ctx.auth.impersonator?.id ?? null,
        actor: currentActor()?.id ?? null,
        billing: ctx.auth.can('billing'),
        viaGuard: web.impersonator(ctx)?.id ?? null,
      }))
      router.post('/impersonate/:id', { use: ['session', 'auth'] }, async (ctx) => {
        const target = await web.impersonate(ctx, ctx.params.id!)
        return { target: target.id, actor: currentActor()?.id ?? null }
      })
      router.post('/stop', { use: ['session', 'auth'] }, async (ctx) => ({ stopped: await web.stopImpersonating(ctx) }))
      router.post('/api/impersonate/:id', { use: ['session', 'auth:api'] }, async (ctx) => web.impersonate(ctx, ctx.params.id!))
    },
  })
  const loginAs = async (id: number): Promise<string> => cookieOf((await test.http.post(`/login/${id}`)).headers.get('set-cookie'))
  /** Runs a request with `cookie`, following a rotated session cookie. */
  const call = async (method: 'get' | 'post', path: string, cookie: string) => {
    const response = await test.http[method](path, { headers: { cookie } })
    const next = cookieOf(response.headers.get('set-cookie'))
    return { response, cookie: next === '' ? cookie : next }
  }
  return { test, users, api, events, loginAs, call, stored }
}

describe('impersonation', () => {
  it('an admin acts as the target; currentActor() and ctx.auth.impersonator stay the real admin; stop restores', async () => {
    const { test, events, loginAs, call } = await setup()
    await using _ = test
    let cookie = await loginAs(1)
    const started = await call('post', '/impersonate/3', cookie)
    started.response.assertStatus(200)
    assert.deepEqual(started.response.json(), { target: 3, actor: 1 })
    assert.notEqual(started.cookie, cookie, 'the session id rotates when impersonation starts')
    cookie = started.cookie

    const asTarget = await call('get', '/me', cookie)
    assert.deepEqual(asTarget.response.json(), { user: 3, impersonator: 1, actor: 1, billing: false, viaGuard: 1 })

    const stop = await call('post', '/stop', cookie)
    assert.deepEqual(stop.response.json(), { stopped: true })
    const back = await call('get', '/me', stop.cookie)
    assert.deepEqual(back.response.json(), { user: 1, impersonator: null, actor: null, billing: true, viaGuard: null })

    assert.deepEqual(events.map((entry) => [entry.name, entry.event.actorId, entry.event.targetId, entry.event.reason ?? null, entry.actor]), [
      ['started', 1, 3, null, 1],
      ['stopped', 1, 3, 'stopped', 1],
    ])
  })

  it('without the impersonate ability the request is refused with FCT_E130', async () => {
    const { test, loginAs, call } = await setup()
    await using _ = test
    const cookie = await loginAs(2)
    ;(await call('post', '/impersonate/3', cookie)).response.assertProblem(403, 'FCT_E130')
  })

  it('protected targets: another impersonator, yourself, and unknown ids are refused alike', async () => {
    const { test, loginAs, call } = await setup()
    await using _ = test
    const cookie = await loginAs(1)
    for (const target of [4, 1, 999]) (await call('post', `/impersonate/${target}`, cookie)).response.assertProblem(403, 'FCT_E130')
  })

  it("a change of the actor's credentials ends the impersonation and signs the session out", async () => {
    const { test, users, events, loginAs, call } = await setup()
    await using _ = test
    const cookie = (await call('post', '/impersonate/3', await loginAs(1))).cookie
    ;(await call('get', '/me', cookie)).response.assertStatus(200)
    users.get(1)!.password = 'hash-a-reset'
    ;(await call('get', '/me', cookie)).response.assertProblem(401, 'FCT_E093')
    assert.equal(events.at(-1)?.event.reason, 'credentials-changed')
    // The target's own record was never touched.
    assert.equal(users.get(3)!.password, 'hash-m')
  })

  it('the session stores a fingerprint, never the password hash', async () => {
    const { test, loginAs, call, stored } = await setup()
    await using _ = test
    await call('post', '/impersonate/3', await loginAs(1))
    const text = JSON.stringify([...stored.values()])
    assert.match(text, /"auth\.user_id\.impersonating":\{"target":3,"fp":"[A-Za-z0-9_-]{43}"/)
    assert.ok(!text.includes('hash-a'), "the actor's password hash is not in the session")
  })

  it('stopping when not impersonating returns false; nested impersonation is refused', async () => {
    const { test, loginAs, call } = await setup()
    await using _ = test
    const cookie = await loginAs(1)
    assert.deepEqual((await call('post', '/stop', cookie)).response.json(), { stopped: false })
    const impersonating = (await call('post', '/impersonate/3', cookie)).cookie
    ;(await call('post', '/impersonate/2', impersonating)).response.assertProblem(403, 'FCT_E130')
  })

  it('token guard requests cannot impersonate', async () => {
    const { test, users, api } = await setup()
    await using _ = test
    const token = await api.createToken(users.get(1)!, { name: 'admin', abilities: ['*'] })
    const response = await test.http.post('/api/impersonate/3', { headers: { authorization: `Bearer ${token.plainText}` } })
    response.assertProblem(403, 'FCT_E130')
  })

  it('impersonation never takes a device slot', async () => {
    const { test, loginAs, call } = await setup({ deviceLimit: true })
    await using _ = test
    const cookie = await loginAs(1)
    // The admin's single web slot is in use; impersonating the member must still work, and not use the member's slot.
    ;(await call('post', '/impersonate/3', cookie)).response.assertStatus(200)
    ;(await test.http.post('/login/3')).assertStatus(200)
  })
})
