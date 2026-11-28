import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HttpContext } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'
import { auth, sessionGuard } from '../src/index.ts'
import type { AuthUser, SessionGuard } from '../src/index.ts'

type User = AuthUser & { readonly id: number; readonly role: string } & Record<string, unknown>

const ABILITIES: Readonly<Record<string, readonly string[]>> = {
  root: ['*'],
  support: ['impersonate', 'tickets'],
  billing: ['billing', 'refunds', 'users:delete'],
  agent: ['tickets'],
}

/** The session cookie a response set, as a `cookie` request header value. */
function cookie(response: { readonly headers: Headers }): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0]!
}

async function setup(users: ReadonlyMap<number, User>) {
  const web = sessionGuard<User>({ provider: { findById: async (id) => users.get(Number(id)) }, abilities: (user) => ABILITIES[user.role] ?? [] })
  const test = await createTestApp({
    plugins: [http(), session({ store: 'memory' }), auth({ guards: { web }, default: 'web' })],
    routes: (router) => {
      router.post('/login/:id', { use: ['session'] }, async (ctx) => {
        await web.login(ctx, users.get(Number(ctx.params.id))!)
        return { ok: true }
      })
      router.post('/as/:id', { use: ['session', 'auth'] }, async (ctx) => ({ as: (await web.impersonate(ctx, ctx.params.id!)).id }))
    },
  })
  const loginAs = async (id: number) => cookie(await test.http.post(`/login/${id}`))
  return { test, loginAs }
}

describe('review fixes: impersonation cannot gain abilities', () => {
  it('a support user (impersonate, tickets) cannot impersonate a billing admin (refunds, users:delete)', async () => {
    const users = new Map<number, User>([[1, { id: 1, role: 'support', password: 'h1' }], [3, { id: 3, role: 'billing', password: 'h3' }]])
    const { test, loginAs } = await setup(users)
    await using _ = test
    ;(await test.http.post('/as/3', { headers: { cookie: await loginAs(1) } })).assertProblem(403, 'FCT_E130')
  })

  it('allows a target whose abilities are a subset of the actor’s, and refuses a "*" target unless the actor has "*"', async () => {
    const users = new Map<number, User>([
      [1, { id: 1, role: 'support', password: 'h1' }],
      [2, { id: 2, role: 'agent', password: 'h2' }],
      [4, { id: 4, role: 'root', password: 'h4' }],
    ])
    const { test, loginAs } = await setup(users)
    await using _ = test
    // Each case signs in afresh: a successful impersonation rotates the session id.
    ;(await test.http.post('/as/2', { headers: { cookie: await loginAs(1) } })).assertStatus(200)
    ;(await test.http.post('/as/4', { headers: { cookie: await loginAs(1) } })).assertProblem(403, 'FCT_E130')
  })

  it('refuses when the actor has no detectable credential (passwordDigest) and no credentialVersion', async () => {
    const users = new Map<number, User>([[1, { id: 1, role: 'support', passwordDigest: 'd1' }], [2, { id: 2, role: 'agent', passwordDigest: 'd2' }]])
    const { test, loginAs } = await setup(users)
    await using _ = test
    const response = await test.http.post('/as/2', { headers: { cookie: await loginAs(1) } })
    response.assertProblem(403, 'FCT_E130')
    assert.match(String((response.json() as { detail?: string }).detail), /credentialVersion/)
  })
})

describe('review fixes: new auth members are optional on the public interface', () => {
  it('a 1.1-shaped SessionGuard still type-checks', () => {
    // Compiles only while impersonate/stopImpersonating/impersonator are optional on SessionGuard.
    const legacy: SessionGuard = {
      kind: 'session',
      authenticate: async () => undefined,
      login: async (_ctx: HttpContext) => undefined,
      logout: async () => undefined,
    }
    assert.equal(legacy.kind, 'session')
  })
})
