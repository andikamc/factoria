import assert from 'node:assert/strict'
import { createApp } from '@factoria-js/core'
import { describe, it } from 'node:test'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { createHttpKernel, http } from '@factoria-js/http'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp } from '@factoria-js/testing'
import { auth, authorize, definePolicy, guarded, ormUserProvider, requireAbility, sessionGuard, tokenGuard } from '../src/index.ts'
import type { AuthUser, Guard, Policy, UserProvider } from '../src/index.ts'

interface TestUser extends AuthUser {
  readonly id: number
  readonly name: string
  readonly abilities: readonly string[]
}

const people = new Map<string, TestUser>([
  ['1', { id: 1, name: 'ana', abilities: ['server:update'] }],
  ['2', { id: 2, name: 'bo', abilities: [] }],
])
const provider: UserProvider<TestUser> = { findById: (id) => Promise.resolve(people.get(String(id))) }
const ana = people.get('1') as TestUser
const bo = people.get('2') as TestUser

const dbConfig = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })
const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

function build(guards: Record<string, Guard>, defaultGuard: string, routes: Parameters<typeof createTestApp>[0] extends infer O ? (O extends { routes?: infer R } ? R : never) : never): Promise<TestApp> {
  return createTestApp({ plugins: [http(), database(dbConfig), session({ store: 'memory', cookie: { secure: true } }), auth({ guards, default: defaultGuard })], routes })
}

describe('auth guards binding', () => {
  it('binds a frozen default and copy of the named guards', async () => {
    const bindingGuard = sessionGuard({ provider })
    await using test = await createTestApp({ plugins: [http(), auth({ guards: { web: bindingGuard }, default: 'web' })] })
    const binding = test.app.container.make('auth.guards')
    assert.equal(binding.default, 'web')
    assert.equal(binding.guards.web, bindingGuard)
    assert.equal(Object.isFrozen(binding), true)
    assert.equal(Object.isFrozen(binding.guards), true)
  })
})

describe('token guard', () => {
  const tokens = tokenGuard({ provider })
  const makeApp = (): Promise<TestApp> =>
    build({ api: tokens }, 'api', (router) => {
      router.get('/me', { use: ['auth'] }, ({ auth: a }) => ({ id: a.user.id, guard: a.guard, token: a.token?.name, canUpdate: a.can('server:update') }))
      router.post('/servers/1', { use: ['auth', requireAbility('server:update')] }, () => ({ updated: true }))
      router.post('/unprotected-order', { use: [requireAbility('server:update')] }, () => ({ updated: true }))
    })

  it('plain text is fct_<id>.<secret>, only a sha256 is stored, and the token authenticates', async () => {
    await using test = await makeApp()
    const created = await tokens.createToken(ana, { name: 'ci', abilities: ['server:update'] })
    assert.match(created.plainText, /^fct_[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}$/)
    const row = await test.app.container.make('db').from('factoria_api_tokens').first()
    assert.ok(row)
    assert.match(String(row.token_hash), /^[0-9a-f]{64}$/)
    assert.ok(!JSON.stringify(row).includes(created.plainText.split('.')[1] as string))
    assert.equal(row.last_used_at, null)

    const me = await test.http.get('/me', { headers: { authorization: `Bearer ${created.plainText}` } })
    assert.deepEqual(me.assertStatus(200).json(), { id: 1, guard: 'api', token: 'ci', canUpdate: true })
    const used = await test.app.container.make('db').from('factoria_api_tokens').first()
    assert.notEqual(used?.last_used_at, null)
  })

  it('ACCEPTANCE: a token without server:update gets 403, with it 200', async () => {
    await using test = await makeApp()
    const weak = await tokens.createToken(ana, { name: 'read-only', abilities: ['server:read'] })
    const strong = await tokens.createToken(ana, { name: 'deployer', abilities: ['server:update'] })
    const wildcard = await tokens.createToken(ana, { name: 'root', abilities: ['*'] })
    ;(await test.http.post('/servers/1', { headers: { authorization: `Bearer ${weak.plainText}` } })).assertProblem(403, 'FCT_E094')
    ;(await test.http.post('/servers/1', { headers: { authorization: `Bearer ${strong.plainText}` } })).assertStatus(200)
    ;(await test.http.post('/servers/1', { headers: { authorization: `Bearer ${wildcard.plainText}` } })).assertStatus(200)
  })

  it('ACCEPTANCE: missing, unknown, tampered, expired, revoked and orphaned tokens are 401', async () => {
    await using test = await makeApp()
    const good = await tokens.createToken(ana, { name: 'good', abilities: ['*'] })
    const expired = await tokens.createToken(ana, { name: 'old', abilities: ['*'], expiresAt: Date.now() - 1000 })
    const revoked = await tokens.createToken(ana, { name: 'gone', abilities: ['*'] })
    assert.equal(await tokens.revokeToken(revoked.token.id), true)
    const orphan = await tokens.createToken({ id: 99, name: 'ghost', abilities: [] }, { name: 'orphan', abilities: ['*'] })
    const flipped = good.plainText.slice(0, -1) + (good.plainText.endsWith('A') ? 'B' : 'A')
    const attempts: (string | undefined)[] = [undefined, 'Bearer ', 'Bearer nonsense', 'Bearer fct_aaaaaaaaaaaaaaaa.' + 'a'.repeat(43), `Bearer ${flipped}`, `Bearer ${expired.plainText}`, `Bearer ${revoked.plainText}`, `Bearer ${orphan.plainText}`, `Basic ${good.plainText}`]
    for (const authorization of attempts) {
      const response = await test.http.get('/me', authorization === undefined ? {} : { headers: { authorization } })
      response.assertProblem(401, 'FCT_E093')
    }
    ;(await test.http.get('/me', { headers: { authorization: `Bearer ${good.plainText}` } })).assertStatus(200)
  })

  it('requireAbility without an authenticating middleware fails closed (401)', async () => {
    await using test = await makeApp()
    ;(await test.http.post('/unprotected-order')).assertProblem(401, 'FCT_E093')
  })

  it('revokeAllTokens removes every token of one user', async () => {
    await using test = await makeApp()
    await tokens.createToken(ana, { name: 'a', abilities: [] })
    await tokens.createToken(ana, { name: 'b', abilities: [] })
    const other = await tokens.createToken(bo, { name: 'c', abilities: [] })
    assert.equal(await tokens.revokeAllTokens(ana), 2)
    ;(await test.http.get('/me', { headers: { authorization: `Bearer ${other.plainText}` } })).assertStatus(200)
  })
})

describe('session guard', () => {
  const web = sessionGuard({ provider, abilities: (user) => user.abilities })
  const makeApp = (): Promise<TestApp> =>
    build({ web }, 'web', (router) => {
      router.post('/login', { use: ['session'] }, async (ctx) => {
        await web.login(ctx, ana)
        return { id: ctx.session.id }
      })
      router.post('/logout', { use: ['session'] }, async (ctx) => {
        await web.logout(ctx)
        return { ok: true }
      })
      router.get('/me', { use: ['session', 'auth'] }, ({ auth: a }) => ({ id: a.user.id, guard: a.guard, can: a.can('server:update'), cannot: a.can('other') }))
      router.get('/anon', { use: ['session'] }, ({ session: s }) => ({ id: s.id }))
    })

  it('login stores the user and regenerates the session id; logout ends it', async () => {
    await using test = await makeApp()
    ;(await test.http.get('/me')).assertProblem(401, 'FCT_E093')

    const anon = await test.http.get('/anon')
    assert.equal(anon.headers.get('set-cookie'), null) // nothing written, nothing issued
    const login = await test.http.post('/login')
    const cookie = cookieOf(login.headers.get('set-cookie'))
    assert.match(cookie, /^fct_session=[A-Za-z0-9_-]{43}$/)
    assert.match(login.headers.get('set-cookie') ?? '', /Secure; SameSite=Lax/)
    assert.equal(cookie.split('=')[1], login.json<{ id: string }>().id)

    const me = await test.http.get('/me', { headers: { cookie } })
    assert.deepEqual(me.assertStatus(200).json(), { id: 1, guard: 'web', can: true, cannot: false })

    const out = await test.http.post('/logout', { headers: { cookie } })
    assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/)
    ;(await test.http.get('/me', { headers: { cookie } })).assertProblem(401, 'FCT_E093')
  })

  it('actingAs signs in through the session middleware and switches users in the cookie jar', async () => {
    await using test = await build({ web }, 'web', (router) => {
      router.get('/me', { use: ['session', 'auth'] }, ({ auth: a }) => ({ id: a.user.id, name: (a.user as TestUser).name }))
    })
    assert.equal(test.app.container.make('http.router').list().filter(({ pattern }) => pattern.startsWith('/__factoria_test/')).length, 1)
    const client = test.http.withCookies()
    ;(await client.get('/me')).assertProblem(401, 'FCT_E093')
    await client.actingAs(ana)
    assert.deepEqual((await client.get('/me')).assertStatus(200).json(), { id: 1, name: 'ana' })
    const firstCookie = client.cookies().fct_session
    await client.actingAs(bo)
    assert.deepEqual((await client.get('/me')).assertStatus(200).json(), { id: 2, name: 'bo' })
    assert.notEqual(client.cookies().fct_session, firstCookie)
  })

  it('actingAs reports missing auth/session, unknown guard, and guards without login', async () => {
    await using test = await createTestApp({ plugins: [http(), session({ store: 'memory' })] })
    await assert.rejects(test.http.withCookies().actingAs(ana), /requires auth\(\)/)

    await using noSession = await createTestApp({ plugins: [http(), auth({ guards: { web }, default: 'web' })] })
    await assert.rejects(noSession.http.withCookies().actingAs(ana), /requires the @factoria-js\/session plugin/)

    const api = tokenGuard({ provider })
    await using tokenApp = await build({ web, api }, 'web', () => {})
    const client = tokenApp.http.withCookies()
    await assert.rejects(client.actingAs(ana, { guard: 'missing' }), /unknown auth guard "missing"/)
    await assert.rejects(client.actingAs(ana, { guard: 'api' }), /does not support login/)
  })

  it('does not mount the reserved actingAs route in a production createApp', async () => {
    const app = createApp({
      plugins: [http(), session({ store: 'memory' }), auth({ guards: { web }, default: 'web' })],
      processEnv: {},
    })
    await app.run()
    try {
      assert.equal(app.container.make('http.router').list().some(({ pattern }) => pattern.startsWith('/__factoria_test/')), false)
      const kernel = await createHttpKernel(app, app.container.make('http.config'))
      const response = await kernel.fetch(new Request('http://localhost/__factoria_test/anything/acting-as', { method: 'POST' }))
      assert.equal(response.status, 404)
    } finally {
      await app.shutdown('test finished')
    }
  })

  it('login changes the id of an existing anonymous session (fixation)', async () => {
    await using test = await build({ web }, 'web', (router) => {
      router.get('/visit', { use: ['session'] }, ({ session: s }) => { s.put('visited', true); return { id: s.id } })
      router.post('/login', { use: ['session'] }, async (ctx) => { await web.login(ctx, ana); return { id: ctx.session.id } })
    })
    const before = cookieOf((await test.http.get('/visit')).headers.get('set-cookie'))
    const after = cookieOf((await test.http.post('/login', { headers: { cookie: before } })).headers.get('set-cookie'))
    assert.notEqual(after, before)
    assert.notEqual(after, '')
  })

  it('a session whose user was deleted is signed out', async () => {
    const gone: UserProvider<TestUser> = { findById: (id) => Promise.resolve(id === 1 ? undefined : people.get(String(id))) }
    const fragile = sessionGuard({ provider: { findById: (id) => (gone.findById(id)) } })
    await using test = await build({ web: fragile }, 'web', (router) => {
      router.post('/login', { use: ['session'] }, async (ctx) => { await fragile.login(ctx, ana); return {} })
      router.get('/me', { use: ['session', 'auth'] }, () => ({}))
    })
    const cookie = cookieOf((await test.http.post('/login')).headers.get('set-cookie'))
    ;(await test.http.get('/me', { headers: { cookie } })).assertProblem(401, 'FCT_E093')
  })
})

describe('policies', () => {
  interface Post { readonly id: number; readonly userId: number }
  const posts = new Map<string, Post>([['10', { id: 10, userId: 1 }]])
  const postPolicy = definePolicy({
    update: (user: TestUser, post: Post) => user.id === post.userId,
    broken: (): boolean => { throw new Error('boom') },
    sloppy: () => 'yes' as unknown as boolean,
  })
  const tokens = tokenGuard({ provider })
  const makeApp = (): Promise<TestApp> =>
    build({ api: tokens }, 'api', (router) => {
      router.put('/posts/:id', { use: ['auth'] }, guarded(postPolicy, 'update', (ctx) => posts.get(ctx.params.id), (_ctx, post) => ({ updated: post?.id })))
      // Misconfigured on purpose: no auth middleware at all. The policy wrapper must still refuse.
      router.put('/open/posts/:id', guarded(postPolicy, 'update', (ctx) => posts.get(ctx.params.id), (_ctx, post) => ({ updated: post?.id })))
      const loose: Policy = postPolicy
      router.get('/rule/:name', { use: ['auth'] }, async (ctx) => {
        await authorize(ctx, loose, ctx.params.name, posts.get('10'))
        return { allowed: true }
      })
    })

  it('allows the owner, refuses another user (403)', async () => {
    await using test = await makeApp()
    const owner = await tokens.createToken(ana, { name: 'a', abilities: [] })
    const stranger = await tokens.createToken(bo, { name: 'b', abilities: [] })
    ;(await test.http.put('/posts/10', { headers: { authorization: `Bearer ${owner.plainText}` } })).assertStatus(200).assertJson({ updated: 10 })
    ;(await test.http.put('/posts/10', { headers: { authorization: `Bearer ${stranger.plainText}` } })).assertProblem(403, 'FCT_E094')
  })

  it('ACCEPTANCE: guarded() refuses on a route that lacks the auth middleware', async () => {
    await using test = await makeApp()
    const owner = await tokens.createToken(ana, { name: 'a', abilities: [] })
    // No middleware ran, so nobody is authenticated: refused even though the bearer token is valid.
    ;(await test.http.put('/open/posts/10', { headers: { authorization: `Bearer ${owner.plainText}` } })).assertProblem(401, 'FCT_E093')
    ;(await test.http.put('/open/posts/10')).assertProblem(401, 'FCT_E093')
  })

  it('denies unknown actions, non-true results and rules that throw', async () => {
    await using test = await makeApp()
    const owner = await tokens.createToken(ana, { name: 'a', abilities: [] })
    const headers = { authorization: `Bearer ${owner.plainText}` }
    for (const name of ['missing', 'sloppy', 'broken', 'toString', '__proto__']) {
      ;(await test.http.get(`/rule/${name}`, { headers })).assertProblem(403, 'FCT_E094')
    }
    ;(await test.http.get('/rule/update', { headers })).assertStatus(200)
  })
})

describe('ormUserProvider', () => {
  class Account extends Model.define('accounts', { id: col.increments(), name: col.string(80) }) {}

  it('finds a user through Model.find, and nothing for an unknown id', async () => {
    const db = (await import('@factoria-js/database')).createDatabaseManager(dbConfig)
    try {
      await db.rawQuery('create table accounts (id integer primary key autoincrement, name text not null)')
      useDatabase(db)
      const created = (await Account.create({ name: 'ann' })) as unknown as { id: number }
      const users = ormUserProvider(Account)
      assert.equal(((await users.findById(created.id)) as { name?: string } | undefined)?.name, 'ann')
      assert.equal(await users.findById(created.id + 100), undefined)
    } finally {
      useDatabase(undefined)
      await db.close()
    }
  })
})
