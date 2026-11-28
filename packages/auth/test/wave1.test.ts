import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createHasher } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { auth, passwordAuth, requireAbility, tokenGuard } from '../src/index.ts'
import type { AuthUser, PasswordUser, SessionGuard, UserProvider } from '../src/index.ts'

const dbConfig = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })
const people = new Map<string, AuthUser>([['1', { id: 1 }]])
const provider: UserProvider = { findById: (id) => Promise.resolve(people.get(String(id))) }

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })

describe('exact ability check', () => {
  const tokens = tokenGuard({ provider })
  const makeApp = () =>
    createTestApp({
      plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })],
      routes: (router) => {
        router.post('/exact', { use: ['auth', requireAbility('server:update', { exact: true })] }, () => ({ updated: true }))
        router.post('/loose', { use: ['auth', requireAbility('server:update')] }, () => ({ updated: true }))
      },
    })

  it('requireAbility with exact refuses a wildcard token; can() still accepts it', async () => {
    await using test = await makeApp()
    const wildcard = await tokens.createToken({ id: 1 }, { name: 'root', abilities: ['*'] })
    const named = await tokens.createToken({ id: 1 }, { name: 'deployer', abilities: ['server:update'] })
    ;(await test.http.post('/exact', bearer(wildcard.plainText))).assertProblem(403, 'FCT_E094')
    ;(await test.http.post('/loose', bearer(wildcard.plainText))).assertStatus(200)
    ;(await test.http.post('/exact', bearer(named.plainText))).assertStatus(200)
  })
})

describe('token guard without a provider', () => {
  it('resolves the owner as { id } with the stored owner id', async () => {
    const tokens = tokenGuard({})
    await using test = await createTestApp({
      plugins: [http(), database(dbConfig), auth({ guards: { api: tokens }, default: 'api' })],
      routes: (router) => {
        router.get('/me', { use: ['auth'] }, ({ auth: a }) => ({ id: a.user.id }))
      },
    })
    const created = await tokens.createToken({ id: 42 }, { name: 'ci', abilities: [] })
    const me = await test.http.get('/me', { headers: { authorization: `Bearer ${created.plainText}` } })
    assert.deepEqual(me.assertStatus(200).json(), { id: '42' })
  })
})

describe('passwordAuth session typing', () => {
  it('accepts a session guard typed for a supertype of the provider user, without a cast', async () => {
    interface Account extends PasswordUser {
      readonly role: string
    }
    const hasher = createHasher({ memory: 8192, passes: 1 })
    const account: Account = { id: 7, email: 'ann@example.test', passwordHash: await hasher.make('correct horse battery'), role: 'admin' }
    const logins: AuthUser[] = []
    // Typed for AuthUser, not for Account: the Account the provider returns is assignable to it, so no cast is needed.
    const session: Pick<SessionGuard<AuthUser>, 'login'> = { login: async (_ctx, user) => void logins.push(user) }
    const passwords = passwordAuth<Account>({
      hasher,
      session,
      provider: { findByEmail: async () => account, updatePasswordHash: async () => undefined },
    })
    const signedIn = await passwords.attempt({} as HttpContext, 'ann@example.test', 'correct horse battery')
    assert.equal(signedIn.id, 7)
    assert.equal(logins.length, 1)
  })
})
