import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp, TestResponse } from '@factoria-js/testing'
import { auth, oidcGuard } from '../src/index.ts'
import type { AuthUser, IdTokenClaims, OidcGuard } from '../src/index.ts'
import { startProvider } from './oidc-provider.ts'
import type { Fault, TestProvider } from './oidc-provider.ts'

interface Member extends AuthUser {
  readonly id: number
  readonly sub: string
  readonly email: string | undefined
}

const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

interface Harness {
  readonly provider: TestProvider
  readonly test: TestApp
  readonly guard: OidcGuard<Member>
  readonly members: Map<string, Member>
}

/** Starts the local provider and an app wired to it, runs `body`, and always closes both. */
async function withOidc(body: (harness: Harness) => Promise<void>, overrides: { readonly clientSecret?: string } = {}): Promise<void> {
  const provider = await startProvider()
  let test: TestApp | undefined
  try {
    const members = new Map<string, Member>()
    const users = {
      findById: (id: string | number) => Promise.resolve([...members.values()].find((member) => String(member.id) === String(id))),
      findOrCreateFromClaims: (claims: IdTokenClaims) => {
        let member = members.get(claims.sub)
        if (member === undefined) {
          member = { id: members.size + 1, sub: claims.sub, email: claims.email }
          members.set(claims.sub, member)
        }
        return Promise.resolve(member)
      },
    }
    const guard = oidcGuard<Member>({ issuer: provider.issuer, clientId: provider.clientId, redirectUri: provider.redirectUri, provider: users, ...overrides })
    test = await createTestApp({
      plugins: [http(), session({ store: 'memory' }), auth({ guards: { sso: guard }, default: 'sso' })],
      routes: (router) => {
        router.get('/login', { use: ['session'] }, (ctx) => guard.redirectToProvider(ctx))
        router.get('/callback', { use: ['session'] }, async (ctx) => {
          const { user, claims } = await guard.handleCallback(ctx)
          return { id: user.id, sub: claims.sub, session: ctx.session.id }
        })
        router.get('/me', { use: ['session', 'auth'] }, ({ auth: a }) => ({ id: a.user.id, guard: a.guard }))
      },
    })
    await body({ provider, test, guard, members })
  } finally {
    await test?.close()
    await provider.close()
  }
}

interface Started {
  readonly cookie: string
  /** The provider's /authorize URL the browser was sent to. */
  readonly authorizeUrl: URL
}

async function start({ test }: Harness): Promise<Started> {
  const response = await test.http.get('/login')
  response.assertStatus(302)
  return { cookie: cookieOf(response.headers.get('set-cookie')), authorizeUrl: new URL(response.headers.get('location') ?? '') }
}

/** What the browser does at the provider: follow /authorize and get the callback URL back. */
async function visitProvider(url: URL): Promise<URL> {
  const response = await fetch(url, { redirect: 'manual' })
  assert.equal(response.status, 302, 'provider /authorize should redirect')
  return new URL(response.headers.get('location') ?? '')
}

const callback = (h: Harness, cookie: string, url: URL, edit?: (params: URLSearchParams) => void): Promise<TestResponse> => {
  const params = new URLSearchParams(url.searchParams)
  edit?.(params)
  return h.test.http.get('/callback', { headers: { cookie }, query: Object.fromEntries(params) })
}

describe('OIDC against a local provider', () => {
  it('runs the whole authorization-code + PKCE flow and signs the user in with a new session id', async () => {
    await withOidc(async (h) => {
      const { cookie, authorizeUrl } = await start(h)
      const query = authorizeUrl.searchParams
      assert.equal(authorizeUrl.origin, h.provider.issuer)
      assert.equal(authorizeUrl.pathname, '/authorize')
      assert.equal(query.get('response_type'), 'code')
      assert.equal(query.get('client_id'), h.provider.clientId)
      assert.equal(query.get('redirect_uri'), h.provider.redirectUri)
      assert.equal(query.get('scope'), 'openid profile email')
      assert.equal(query.get('code_challenge_method'), 'S256')
      assert.match(query.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/)
      assert.ok((query.get('state') ?? '').length >= 32)
      assert.ok((query.get('nonce') ?? '').length >= 32)

      const back = await visitProvider(authorizeUrl)
      const done = await callback(h, cookie, back)
      done.assertStatus(200)
      assert.deepEqual({ id: done.json<{ id: number }>().id, sub: done.json<{ sub: string }>().sub }, { id: 1, sub: 'user-42' })

      const fresh = cookieOf(done.headers.get('set-cookie'))
      assert.notEqual(fresh, '')
      assert.notEqual(fresh, cookie, 'the session id must change at sign-in')
      ;(await h.test.http.get('/me', { headers: { cookie: fresh } })).assertStatus(200).assertJson({ id: 1, guard: 'sso' })
      ;(await h.test.http.get('/me', { headers: { cookie } })).assertProblem(401, 'FCT_E093')
    })
  })

  it('works with a client secret configured, and caches discovery and the JWKS', async () => {
    await withOidc(
      async (h) => {
        for (let round = 0; round < 2; round++) {
          const { cookie, authorizeUrl } = await start(h)
          ;(await callback(h, cookie, await visitProvider(authorizeUrl))).assertStatus(200)
        }
        assert.equal(h.provider.discoveryFetches, 1)
        assert.equal(h.provider.jwksFetches, 1)
        assert.equal(h.members.size, 1, 'the same subject is the same user')
      },
      { clientSecret: 'shh' },
    )
  })

  it('wrong state is FCT_E095', async () => {
    await withOidc(async (h) => {
      const { cookie, authorizeUrl } = await start(h)
      const back = await visitProvider(authorizeUrl)
      ;(await callback(h, cookie, back, (p) => p.set('state', 'forged'))).assertProblem(400, 'FCT_E095')
      assert.equal(h.members.size, 0)
    })
  })

  it('a callback without a started sign-in, or a replayed one, is FCT_E095', async () => {
    await withOidc(async (h) => {
      const { cookie, authorizeUrl } = await start(h)
      const back = await visitProvider(authorizeUrl)
      ;(await h.test.http.get('/callback', { query: Object.fromEntries(back.searchParams) })).assertProblem(400, 'FCT_E095')
      ;(await callback(h, cookie, back)).assertStatus(200)
      // Same cookie again: the pending sign-in was consumed by the first callback.
      ;(await callback(h, cookie, back)).assertProblem(400, 'FCT_E095')
    })
  })

  it('an error from the provider, or a missing code, is FCT_E095', async () => {
    await withOidc(async (h) => {
      const { cookie, authorizeUrl } = await start(h)
      const back = await visitProvider(authorizeUrl)
      ;(await callback(h, cookie, back, (p) => { p.delete('code'); p.set('error', 'access_denied') })).assertProblem(400, 'FCT_E095')
      const second = await start(h)
      const again = await visitProvider(second.authorizeUrl)
      ;(await callback(h, second.cookie, again, (p) => p.delete('code'))).assertProblem(400, 'FCT_E095')
    })
  })

  it('PKCE verifier mismatch: the provider refuses and the sign-in fails with FCT_E095', async () => {
    await withOidc(async (h) => {
      const { cookie, authorizeUrl } = await start(h)
      // The browser is made to ask the provider for a code bound to a different challenge.
      authorizeUrl.searchParams.set('code_challenge', 'A'.repeat(43))
      const back = await visitProvider(authorizeUrl)
      ;(await callback(h, cookie, back)).assertProblem(400, 'FCT_E095')
      assert.equal(h.provider.refusals, 1)
      assert.equal(h.members.size, 0)
    })
  })

  const faults: readonly [Fault, string][] = [
    ['tamper-signature', 'a tampered ID token signature'],
    ['wrong-key', 'an ID token signed by another key'],
    ['wrong-nonce', 'a wrong nonce'],
    ['wrong-audience', 'a wrong audience'],
    ['wrong-issuer', 'a wrong issuer'],
    ['expired', 'an expired ID token'],
    ['alg-none', 'alg=none'],
  ]
  for (const [fault, label] of faults) {
    it(`${label} is FCT_E095 and nobody is signed in`, async () => {
      await withOidc(async (h) => {
        h.provider.fault = fault
        const { cookie, authorizeUrl } = await start(h)
        const response = await callback(h, cookie, await visitProvider(authorizeUrl))
        response.assertProblem(400, 'FCT_E095')
        assert.equal(h.members.size, 0)
        assert.doesNotMatch(response.text, /nonce|signature|audience|issuer|expired|alg/i, 'the client learns only that sign-in failed')
        ;(await h.test.http.get('/me', { headers: { cookie } })).assertProblem(401, 'FCT_E093')
      })
    })
  }

  it('an unreachable provider is FCT_E095, not a hang', async () => {
    const provider = await startProvider()
    const issuer = provider.issuer
    await provider.close()
    const guard = oidcGuard<Member>({
      issuer,
      clientId: 'x',
      redirectUri: 'http://127.0.0.1/callback',
      timeoutMs: 2000,
      provider: { findById: () => Promise.resolve(undefined), findOrCreateFromClaims: () => Promise.reject(new Error('unused')) },
    })
    await using test = await createTestApp({
      plugins: [http(), session({ store: 'memory' })],
      routes: (router) => router.get('/login', { use: ['session'] }, (ctx) => guard.redirectToProvider(ctx)),
    })
    ;(await test.http.get('/login')).assertProblem(400, 'FCT_E095')
  })
})
