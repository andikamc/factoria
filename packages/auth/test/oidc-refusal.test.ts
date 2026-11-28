import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp } from '@factoria-js/testing'
import { auth, oidcGuard } from '../src/index.ts'
import type { AuthUser, IdTokenClaims, OidcGuard } from '../src/index.ts'
import { startProvider } from './oidc-provider.ts'
import type { TestProvider } from './oidc-provider.ts'

interface Member extends AuthUser {
  readonly id: number
  readonly sub: string
}

const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

interface Harness {
  readonly provider: TestProvider
  readonly test: TestApp
  readonly guard: OidcGuard<Member>
  readonly members: Map<string, Member>
}

async function withOidc(body: (harness: Harness) => Promise<void>, failLookup = false): Promise<void> {
  const provider = await startProvider()
  let test: TestApp | undefined
  try {
    const members = new Map<string, Member>()
    const users = {
      findById: (id: string | number) => Promise.resolve([...members.values()].find((member) => String(member.id) === String(id))),
      findOrCreateFromClaims: (claims: IdTokenClaims) => {
        if (failLookup) return Promise.reject(new Error('user table is down'))
        let member = members.get(claims.sub)
        if (member === undefined) {
          member = { id: members.size + 1, sub: claims.sub }
          members.set(claims.sub, member)
        }
        return Promise.resolve(member)
      },
    }
    const guard = oidcGuard<Member>({ issuer: provider.issuer, clientId: provider.clientId, redirectUri: provider.redirectUri, provider: users })
    test = await createTestApp({
      plugins: [http(), session({ store: 'memory' }), auth({ guards: { sso: guard }, default: 'sso' })],
      routes: (router) => {
        router.get('/login', { use: ['session'] }, (ctx) => guard.redirectToProvider(ctx))
        router.get('/callback', { use: ['session'] }, async (ctx) => {
          const { user } = await guard.handleCallback(ctx)
          return { id: user.id }
        })
        router.get('/callback-result', { use: ['session'] }, async (ctx) => {
          const outcome = await guard.handleCallbackResult(ctx)
          return outcome.refused ? { refused: true, reason: outcome.reason } : { refused: false, id: outcome.user.id }
        })
        router.get('/me', { use: ['session', 'auth'] }, ({ auth: a }) => ({ id: a.user.id }))
      },
    })
    await body({ provider, test, guard, members })
  } finally {
    await test?.close()
    await provider.close()
  }
}

async function start(h: Harness): Promise<{ cookie: string; back: URL }> {
  const response = await h.test.http.get('/login')
  response.assertStatus(302)
  const authorize = new URL(response.headers.get('location') ?? '')
  const provider = await fetch(authorize, { redirect: 'manual' })
  assert.equal(provider.status, 302)
  return { cookie: cookieOf(response.headers.get('set-cookie')), back: new URL(provider.headers.get('location') ?? '') }
}

describe('OIDC callback refusal', () => {
  it('handleCallback still throws FCT_E095 on a state mismatch (default behaviour)', async () => {
    await withOidc(async (h) => {
      const { cookie, back } = await start(h)
      back.searchParams.set('state', 'forged')
      const response = await h.test.http.get('/callback', { headers: { cookie }, query: Object.fromEntries(back.searchParams) })
      response.assertProblem(400, 'FCT_E095')
    })
  })

  it('handleCallbackResult resolves refused on a state mismatch and signs nobody in', async () => {
    await withOidc(async (h) => {
      const { cookie, back } = await start(h)
      back.searchParams.set('state', 'forged')
      const response = await h.test.http.get('/callback-result', { headers: { cookie }, query: Object.fromEntries(back.searchParams) })
      response.assertStatus(200).assertJson({ refused: true, reason: 'state does not match' })
      assert.equal(h.members.size, 0)
      ;(await h.test.http.get('/me', { headers: { cookie } })).assertProblem(401, 'FCT_E093')
    })
  })

  it('handleCallbackResult resolves refused when the provider reports an error', async () => {
    await withOidc(async (h) => {
      const { cookie, back } = await start(h)
      back.searchParams.delete('code')
      back.searchParams.set('error', 'access_denied')
      const response = await h.test.http.get('/callback-result', { headers: { cookie }, query: Object.fromEntries(back.searchParams) })
      response.assertStatus(200).assertJson({ refused: true, reason: 'the provider refused: access_denied' })
      assert.equal(h.members.size, 0)
    })
  })

  it('handleCallbackResult still throws when the user lookup fails (not a refusal)', async () => {
    await withOidc(async (h) => {
      const { cookie, back } = await start(h)
      const response = await h.test.http.get('/callback-result', { headers: { cookie }, query: Object.fromEntries(back.searchParams) })
      response.assertStatus(500)
      assert.equal(h.members.size, 0)
    }, true)
  })
})
