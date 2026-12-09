import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createApp } from '@factoria-js/core'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'
import {
  anyOf,
  auth,
  oidcGuard,
  requireAbility,
  requireAnyAbility,
  sessionGuard,
  sharedSecretGuard,
  tokenGuard,
} from '../src/index.ts'
import type { AuthUser, IdTokenClaims, UserProvider } from '../src/index.ts'
import { runAuthTokenCreate, runAuthTokenPrune, runAuthTokenRevoke } from '../src/auth-token-command.ts'
import { startProvider } from './oidc-provider.ts'

const dbConfig = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })
const SECRET_32 = '0123456789abcdef0123456789abcdef'
const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

function captureOutput() {
  const stdout: string[] = []
  const stderr: string[] = []
  const results: unknown[] = []
  return {
    stdout,
    stderr,
    results,
    output: {
      line: (text = '') => void stdout.push(text),
      success: (text: string) => void stdout.push(text),
      error: (text: string) => void stderr.push(text),
      result: (data: unknown) => void results.push(data),
    },
  }
}

describe('requireAnyAbility', () => {
  it('allows when the caller has any listed ability (or * unless exact), and fails closed otherwise', async () => {
    const users = new Map<number, AuthUser>([[1, { id: 1 }]])
    const tokens = tokenGuard({ provider: { findById: async (id) => users.get(Number(id)) } })
    const abilities = ['files:write', 'files:upload']

    await using test = await createTestApp({
      plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })],
      routes: (router) => {
        router.post('/upload', { use: ['auth', requireAnyAbility(abilities)] }, () => ({ ok: true }))
        router.post('/upload-exact', { use: ['auth', requireAnyAbility(abilities, { exact: true })] }, () => ({ ok: true }))
        router.post('/empty', { use: ['auth', requireAnyAbility([])] }, () => ({ ok: true }))
        router.post('/unauthenticated', { use: [requireAnyAbility(['files:write'])] }, () => ({ ok: true }))
      },
    })

    // Mutating the caller array after registration must not change the middleware.
    abilities.push('admin:all')

    const writer = await tokens.createToken({ id: 1 }, { name: 'writer', abilities: ['files:write'] })
    const uploader = await tokens.createToken({ id: 1 }, { name: 'uploader', abilities: ['files:upload'] })
    const reader = await tokens.createToken({ id: 1 }, { name: 'reader', abilities: ['files:read'] })
    const admin = await tokens.createToken({ id: 1 }, { name: 'admin', abilities: ['admin:all'] })
    const wildcard = await tokens.createToken({ id: 1 }, { name: 'root', abilities: ['*'] })

    ;(await test.http.post('/upload', { headers: { authorization: `Bearer ${writer.plainText}` } })).assertStatus(200)
    ;(await test.http.post('/upload', { headers: { authorization: `Bearer ${uploader.plainText}` } })).assertStatus(200)
    ;(await test.http.post('/upload', { headers: { authorization: `Bearer ${wildcard.plainText}` } })).assertStatus(200)
    ;(await test.http.post('/upload', { headers: { authorization: `Bearer ${reader.plainText}` } })).assertProblem(403, 'FCT_E094')
    ;(await test.http.post('/upload', { headers: { authorization: `Bearer ${admin.plainText}` } })).assertProblem(403, 'FCT_E094')

    ;(await test.http.post('/upload-exact', { headers: { authorization: `Bearer ${wildcard.plainText}` } })).assertProblem(403, 'FCT_E094')
    ;(await test.http.post('/upload-exact', { headers: { authorization: `Bearer ${uploader.plainText}` } })).assertStatus(200)

    ;(await test.http.post('/empty', { headers: { authorization: `Bearer ${wildcard.plainText}` } })).assertProblem(403, 'FCT_E094')
    ;(await test.http.post('/unauthenticated')).assertProblem(401, 'FCT_E093')
  })
})

describe('sharedSecretGuard and anyOf', () => {
  it('refuses to build sharedSecretGuard when secret is empty or shorter than 32 chars, or header is empty', () => {
    assert.throws(() => sharedSecretGuard({ header: 'x-secret', secret: '', user: { id: 'svc' } }), { code: 'FCT_E024' })
    assert.throws(() => sharedSecretGuard({ header: 'x-secret', secret: 'a'.repeat(31), user: { id: 'svc' } }), { code: 'FCT_E024' })
    assert.throws(() => sharedSecretGuard({ header: '   ', secret: SECRET_32, user: { id: 'svc' } }), { code: 'FCT_E024' })
  })

  it('authenticates matching header in constant time, rejects wrong/missing/length-mismatched values, and never logs the header', async () => {
    const guard = sharedSecretGuard({
      header: 'x-internal-secret',
      secret: SECRET_32,
      user: { id: 'internal-worker' },
      abilities: ['jobs:dispatch'],
    })
    assert.equal(guard.kind, 'shared-secret')

    await using test = await createTestApp({
      plugins: [http(), auth({ guards: { internal: guard }, default: 'internal' })],
      routes: (router) => {
        router.post('/jobs', { use: ['auth', requireAbility('jobs:dispatch')] }, ({ auth: a }) => ({
          user: a.user.id,
          guard: a.guard,
        }))
        router.post('/forbidden', { use: ['auth', requireAbility('admin')] }, () => ({ ok: true }))
      },
    })

    const ok = await test.http.post('/jobs', { headers: { 'x-internal-secret': SECRET_32 } })
    assert.deepEqual(ok.assertStatus(200).json(), { user: 'internal-worker', guard: 'internal' })

    const badSecret = `${SECRET_32.slice(0, -1)}X`
    const shortSecret = 'too-short'
    for (const headers of [{}, { 'x-internal-secret': '' }, { 'x-internal-secret': badSecret }, { 'x-internal-secret': shortSecret }]) {
      ;(await test.http.post('/jobs', { headers })).assertProblem(401, 'FCT_E093')
    }
    ;(await test.http.post('/forbidden', { headers: { 'x-internal-secret': SECRET_32 } })).assertProblem(403, 'FCT_E094')

    const dumpedLogs = JSON.stringify(test.logs.records)
    assert.equal(dumpedLogs.includes(SECRET_32), false)
    assert.equal(dumpedLogs.includes(badSecret), false)
    assert.equal(dumpedLogs.includes(shortSecret), false)
  })

  it('anyOf tries guards in order, supports combined or named kind, and attaches inner guards', async () => {
    assert.throws(() => anyOf(), { code: 'FCT_E024' })
    assert.throws(() => anyOf('   ', sharedSecretGuard({ header: 'x-s', secret: SECRET_32, user: { id: 1 } })), { code: 'FCT_E024' })

    const tokens = tokenGuard({ provider: { findById: async (id) => ({ id: Number(id) }) } })
    const secretGuard = sharedSecretGuard({
      header: 'x-service-key',
      secret: SECRET_32,
      user: { id: 'svc' },
      abilities: ['metrics:write'],
    })

    const combined = anyOf(tokens, secretGuard)
    assert.equal(combined.kind, 'token|shared-secret')
    const named = anyOf('api-or-service', tokens, secretGuard)
    assert.equal(named.kind, 'api-or-service')

    await using test = await createTestApp({
      plugins: [http(), database(dbConfig), auth({ guards: { api: named }, default: 'api' })],
      routes: (router) => {
        router.get('/who', { use: ['auth'] }, ({ auth: a }) => ({
          id: a.user.id,
          guard: a.guard,
          tokenName: a.token?.name ?? null,
          canMetrics: a.can('metrics:write'),
        }))
      },
    })

    const created = await tokens.createToken({ id: 7 }, { name: 'cli', abilities: ['read'] })

    // First guard wins when both credentials are sent.
    const both = await test.http.get('/who', {
      headers: { authorization: `Bearer ${created.plainText}`, 'x-service-key': SECRET_32 },
    })
    assert.deepEqual(both.assertStatus(200).json(), { id: 7, guard: 'api', tokenName: 'cli', canMetrics: false })

    // Falls back to second guard when first returns undefined.
    const second = await test.http.get('/who', { headers: { 'x-service-key': SECRET_32 } })
    assert.deepEqual(second.assertStatus(200).json(), { id: 'svc', guard: 'api', tokenName: null, canMetrics: true })

    // Neither authenticates -> 401.
    ;(await test.http.get('/who')).assertProblem(401, 'FCT_E093')
  })
})

describe('OIDC findOrCreateFromClaims null/undefined refusal', () => {
  it('treats null and undefined return values as refusal (FCT_E095 in handleCallback, refused in handleCallbackResult)', async () => {
    const provider = await startProvider()
    let test: Awaited<ReturnType<typeof createTestApp>> | undefined
    try {
      let nextReturn: AuthUser | null | undefined = undefined
      const users: UserProvider<AuthUser> & Required<Pick<UserProvider<AuthUser>, 'findOrCreateFromClaims'>> = {
        findById: async () => undefined,
        findOrCreateFromClaims: async (_claims: IdTokenClaims) => nextReturn,
      }
      const guard = oidcGuard({ issuer: provider.issuer, clientId: provider.clientId, redirectUri: provider.redirectUri, provider: users })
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

      const start = async () => {
        const res = await test!.http.get('/login')
        const authUrl = new URL(res.headers.get('location') ?? '')
        const idpRes = await fetch(authUrl, { redirect: 'manual' })
        return { cookie: cookieOf(res.headers.get('set-cookie')), back: new URL(idpRes.headers.get('location') ?? '') }
      }

      // undefined -> handleCallback throws FCT_E095
      nextReturn = undefined
      const flow1 = await start()
      ;(await test.http.get('/callback', { headers: { cookie: flow1.cookie }, query: Object.fromEntries(flow1.back.searchParams) })).assertProblem(400, 'FCT_E095')
      ;(await test.http.get('/me', { headers: { cookie: flow1.cookie } })).assertProblem(401, 'FCT_E093')

      // null -> handleCallbackResult resolves refused
      nextReturn = null
      const flow2 = await start()
      const res2 = await test.http.get('/callback-result', { headers: { cookie: flow2.cookie }, query: Object.fromEntries(flow2.back.searchParams) })
      assert.deepEqual(res2.assertStatus(200).json(), { refused: true, reason: 'the user provider refused the claims' })
      ;(await test.http.get('/me', { headers: { cookie: flow2.cookie } })).assertProblem(401, 'FCT_E093')
    } finally {
      await test?.close()
      await provider.close()
    }
  })
})

describe('TokenGuard listTokens, findToken, revokeOwnedToken, pruneExpired', () => {
  it('lists, finds, revokes only when owned, prunes expired tokens, and never returns hashes or plain secrets', async () => {
    let clock = 1_000_000
    const tokens = tokenGuard({ now: () => clock })

    await using app = await createTestApp({
      plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })],
      routes: (router) => {
        router.get('/me', { use: ['auth'] }, ({ auth: a }) => ({ id: a.user.id }))
      },
    })
    assert.ok(app.app)

    const alice = { id: 'alice' }
    const bob = { id: 'bob' }

    const t1 = await tokens.createToken(alice, { name: 'laptop', abilities: ['read'], expiresAt: 1_500_000 })
    clock = 1_000_010
    const t2 = await tokens.createToken(alice, { name: 'ci', abilities: ['deploy'] })
    clock = 1_000_020
    const t3 = await tokens.createToken(bob, { name: 'bob-old', abilities: ['*'], expiresAt: 1_200_000 })

    const aliceList = await tokens.listTokens(alice)
    assert.equal(aliceList.length, 2)
    assert.deepEqual(aliceList.map((item) => item.id), [t1.token.id, t2.token.id])
    assert.equal(aliceList[0]!.userId, 'alice')
    assert.equal(aliceList[0]!.name, 'laptop')
    assert.deepEqual(aliceList[0]!.abilities, ['read'])
    assert.equal(aliceList[0]!.expiresAt, 1_500_000)
    assert.equal(aliceList[0]!.lastUsedAt, undefined)
    assert.equal(aliceList[0]!.createdAt, 1_000_000)

    const found = await tokens.findToken(t2.token.id)
    assert.ok(found)
    assert.equal(found.id, t2.token.id)
    assert.equal(found.userId, 'alice')
    assert.equal(await tokens.findToken('missing-id'), undefined)

    // Never expose token_hash, tokenHash, or plain secrets.
    const serialized = JSON.stringify({ aliceList, found })
    assert.equal(serialized.includes('token_hash'), false)
    assert.equal(serialized.includes('tokenHash'), false)
    assert.equal(serialized.includes('plainText'), false)
    assert.equal(serialized.includes(t1.plainText.split('.')[1]!), false)
    assert.equal(serialized.includes(t2.plainText.split('.')[1]!), false)

    // revokeOwnedToken fails when called with another user's id.
    assert.equal(await tokens.revokeOwnedToken(t1.token.id, bob), false)
    assert.ok(await tokens.findToken(t1.token.id))
    assert.equal(await tokens.revokeOwnedToken(t2.token.id, alice), true)
    assert.equal(await tokens.findToken(t2.token.id), undefined)
    assert.equal(await tokens.revokeOwnedToken('does-not-exist', alice), false)

    // pruneExpired deletes only tokens with expiresAt <= before, never non-expiring tokens.
    const t4 = await tokens.createToken(alice, { name: 'permanent', abilities: ['read'] })
    assert.equal(await tokens.pruneExpired(1_200_000), 1)
    assert.equal(await tokens.findToken(t3.token.id), undefined)
    assert.ok(await tokens.findToken(t1.token.id))
    assert.ok(await tokens.findToken(t4.token.id))

    // Default `before` uses `now()`.
    clock = 1_600_000
    assert.equal(await tokens.pruneExpired(), 1)
    assert.equal(await tokens.findToken(t1.token.id), undefined)
    assert.ok(await tokens.findToken(t4.token.id))
  })
})

describe('TokenGuard id shape and pruneExpired options', () => {
  it('createToken never returns an id starting with `-`, so the CLI can take it as an argument', async () => {
    const tokens = tokenGuard({ now: () => 1_000_000 })
    await using app = await createTestApp({ plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })] })
    assert.ok(app.app)
    const ids = new Set<string>()
    for (let i = 0; i < 2000; i++) {
      const created = await tokens.createToken({ id: 1 }, { name: `t${i}`, abilities: [] })
      assert.match(created.token.id, /^[A-Za-z0-9_-]{16}$/)
      assert.equal(created.token.id.startsWith('-'), false)
      ids.add(created.token.id)
    }
    assert.equal(ids.size, 2000)
  })

  it('pruneExpired({ user }) deletes only that user\'s expired tokens; before accepts Date, number and options', async () => {
    let clock = 1_000_000
    const tokens = tokenGuard({ now: () => clock })
    await using app = await createTestApp({ plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })] })
    assert.ok(app.app)
    const alice = { id: 'alice' }
    const bob = { id: 'bob' }
    await tokens.createToken(alice, { name: 'a-old', abilities: [], expiresAt: 1_100_000 })
    await tokens.createToken(alice, { name: 'a-new', abilities: [], expiresAt: 1_900_000 })
    const bobOld = await tokens.createToken(bob, { name: 'b-old', abilities: [], expiresAt: 1_100_000 })
    await tokens.createToken(alice, { name: 'a-forever', abilities: [] })

    assert.equal(await tokens.pruneExpired({ before: 1_200_000, user: alice }), 1)
    assert.equal((await tokens.listTokens(alice)).length, 2)
    assert.ok(await tokens.findToken(bobOld.token.id))

    assert.equal(await tokens.pruneExpired({ before: 1_200_000, user: { id: 'bob' } }), 1)
    assert.equal(await tokens.findToken(bobOld.token.id), undefined)

    assert.equal(await tokens.pruneExpired(new Date(2_000_000)), 1)
    assert.equal((await tokens.listTokens(alice)).length, 1)

    await tokens.createToken(alice, { name: 'a-again', abilities: [], expiresAt: 1_300_000 })
    assert.equal(await tokens.pruneExpired(1_400_000), 1)
    clock = 1_500_000
    assert.equal(await tokens.pruneExpired(), 0)
  })

  it('a non-finite cutoff in options throws FCT_E090 and deletes nothing', async () => {
    const tokens = tokenGuard({ now: () => 1_000_000 })
    await using app = await createTestApp({ plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })] })
    assert.ok(app.app)
    await tokens.createToken({ id: 'alice' }, { name: 'a', abilities: [], expiresAt: 1_100_000 })
    await assert.rejects(tokens.pruneExpired({ before: Number.NaN, user: { id: 'alice' } }), (error: unknown) => (error as { code?: string }).code === 'FCT_E090')
    await assert.rejects(tokens.pruneExpired({ before: new Date('invalid') }), (error: unknown) => (error as { code?: string }).code === 'FCT_E090')
    assert.equal((await tokens.listTokens({ id: 'alice' })).length, 1)
  })
})

describe('auth:token:* CLI commands', () => {
  it('registers auth:token:* commands only when a token guard is configured, and rejects invalid tokenGuard option', async () => {
    const appWithoutToken = createApp({
      plugins: [
        http(),
        session({ store: 'memory' }),
        auth({ guards: { web: sessionGuard({ provider: { findById: async () => undefined } }) }, default: 'web' }),
      ],
    })
    await appWithoutToken.register()
    await appWithoutToken.boot()
    const withoutNames = appWithoutToken.extensions.get('command').map((entry) => (entry.args[0] as { name: string }).name)
    assert.equal(withoutNames.includes('auth:user'), true)
    assert.equal(withoutNames.includes('auth:token:create'), false)
    assert.equal(withoutNames.includes('auth:token:revoke'), false)
    assert.equal(withoutNames.includes('auth:token:prune'), false)
    await appWithoutToken.shutdown()

    const tokens = tokenGuard({})
    const appWithToken = createApp({
      plugins: [
        http(),
        database(dbConfig),
        auth({ guards: { api: tokens }, default: 'api' }),
      ],
    })
    await appWithToken.register()
    await appWithToken.boot()
    const withNames = appWithToken.extensions.get('command').map((entry) => (entry.args[0] as { name: string }).name)
    assert.equal(withNames.includes('auth:token:create'), true)
    assert.equal(withNames.includes('auth:token:revoke'), true)
    assert.equal(withNames.includes('auth:token:prune'), true)
    await appWithToken.shutdown()

    assert.throws(
      () =>
        auth({
          guards: { web: sessionGuard({ provider: { findById: async () => undefined } }) },
          default: 'web',
          tokenGuard: 'web',
        }),
      { code: 'FCT_E024' },
    )
  })

  it('auth:token:create prints plain token once on stdout only, revoke removes it, and prune drops expired', async () => {
    let clock = 10_000
    const tokens = tokenGuard({ now: () => clock })
    await using test = await createTestApp({
      plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })],
      routes: (router) => {
        router.get('/me', { use: ['auth'] }, ({ auth: a }) => ({ id: a.user.id, canRead: a.can('read'), canWrite: a.can('write') }))
      },
    })

    const guards = { api: tokens }

    // Create with --user, --name, --abilities, --expires-days
    const c1 = captureOutput()
    const exitCreate = await runAuthTokenCreate(
      { flags: { user: '42', name: 'deploy', abilities: 'read, write', 'expires-days': 2 }, output: c1.output },
      guards,
      'api',
      () => clock,
    )
    assert.equal(exitCreate, 0)
    assert.equal(c1.stderr.length, 0)
    const plainLines = c1.stdout.filter((line) => line.startsWith('fct_'))
    assert.equal(plainLines.length, 1, 'plain token must be printed exactly once on stdout')
    const plain = plainLines[0]!
    const resObj = c1.results[0] as { id: string; plainText: string; expiresAt: number; abilities: readonly string[] }
    assert.equal(resObj.plainText, plain)
    assert.deepEqual(resObj.abilities, ['read', 'write'])
    assert.equal(resObj.expiresAt, 10_000 + 2 * 86_400_000)

    const me = await test.http.get('/me', { headers: { authorization: `Bearer ${plain}` } })
    assert.deepEqual(me.assertStatus(200).json(), { id: '42', canRead: true, canWrite: true })

    // Invalid flags fail cleanly on stderr.
    const cBad = captureOutput()
    assert.equal(await runAuthTokenCreate({ flags: { user: '', output: undefined } as never, output: cBad.output }, guards, 'api'), 1)
    assert.equal(cBad.stdout.length, 0)
    assert.equal(cBad.stderr.length, 1)

    const cBadDays = captureOutput()
    assert.equal(await runAuthTokenCreate({ flags: { user: '1', 'expires-days': 0 }, output: cBadDays.output }, guards, 'api'), 1)
    assert.equal(cBadDays.stderr.length, 1)

    // Revoke existing and missing.
    const cRevoke = captureOutput()
    assert.equal(await runAuthTokenRevoke({ args: { id: resObj.id }, flags: {}, output: cRevoke.output }, guards, 'api'), 0)
    assert.deepEqual(cRevoke.results[0], { id: resObj.id, revoked: true })
    ;(await test.http.get('/me', { headers: { authorization: `Bearer ${plain}` } })).assertProblem(401, 'FCT_E093')

    const cMissing = captureOutput()
    assert.equal(await runAuthTokenRevoke({ args: { id: resObj.id }, flags: {}, output: cMissing.output }, guards, 'api'), 1)
    assert.deepEqual(cMissing.results[0], { id: resObj.id, revoked: false })

    // Prune expired tokens.
    await tokens.createToken({ id: '1' }, { name: 'short', abilities: [], expiresAt: 20_000 })
    await tokens.createToken({ id: '1' }, { name: 'long', abilities: [], expiresAt: 50_000 })
    clock = 30_000
    const cPrune = captureOutput()
    assert.equal(await runAuthTokenPrune({ flags: {}, output: cPrune.output }, guards, 'api'), 0)
    assert.deepEqual(cPrune.results[0], { pruned: 1 })
  })
})

describe('sessionGuard async abilities(user, ctx)', () => {
  it('resolves async abilities using user and ctx, including during impersonation checks', async () => {
    interface Member extends AuthUser {
      readonly id: number
      readonly role: 'admin' | 'member'
      readonly password: string
    }
    const members = new Map<number, Member>([
      [1, { id: 1, role: 'admin', password: 'h1' }],
      [2, { id: 2, role: 'member', password: 'h2' }],
    ])

    const web = sessionGuard<Member>({
      provider: { findById: async (id) => members.get(Number(id)) },
      abilities: async (user, ctx) => {
        await Promise.resolve()
        const tenantScope = ctx.headers.get('x-tenant')
        const base = user.role === 'admin' ? ['impersonate', 'read'] : ['read']
        return tenantScope === 'acme' ? [...base, 'acme:write'] : base
      },
    })

    await using test = await createTestApp({
      plugins: [http(), session({ store: 'memory' }), auth({ guards: { web }, default: 'web' })],
      routes: (router) => {
        router.post('/login/:id', { use: ['session'] }, async (ctx) => {
          await web.login(ctx, members.get(Number(ctx.params.id))!)
          return { ok: true }
        })
        router.post('/impersonate/:id', { use: ['session', 'auth'] }, async (ctx) => ({ as: (await web.impersonate(ctx, ctx.params.id!)).id }))
        router.get('/me', { use: ['session', 'auth'] }, ({ auth: a }) => ({
          id: a.user.id,
          impersonator: a.impersonator?.id ?? null,
          canRead: a.can('read'),
          canAcmeWrite: a.can('acme:write'),
        }))
        router.post('/acme', { use: ['session', 'auth', requireAbility('acme:write')] }, () => ({ ok: true }))
      },
    })

    const cookie = cookieOf((await test.http.post('/login/1')).headers.get('set-cookie'))
    assert.deepEqual(
      (await test.http.get('/me', { headers: { cookie, 'x-tenant': 'acme' } })).assertStatus(200).json(),
      { id: 1, impersonator: null, canRead: true, canAcmeWrite: true },
    )
    ;(await test.http.post('/acme', { headers: { cookie } })).assertProblem(403, 'FCT_E094')
    ;(await test.http.post('/acme', { headers: { cookie, 'x-tenant': 'acme' } })).assertStatus(200)

    const impRes = await test.http.post('/impersonate/2', { headers: { cookie } })
    assert.deepEqual(impRes.assertStatus(200).json(), { as: 2 })
    const impCookie = cookieOf(impRes.headers.get('set-cookie')) || cookie
    assert.deepEqual(
      (await test.http.get('/me', { headers: { cookie: impCookie } })).assertStatus(200).json(),
      { id: 2, impersonator: 1, canRead: true, canAcmeWrite: false },
    )
  })
})
