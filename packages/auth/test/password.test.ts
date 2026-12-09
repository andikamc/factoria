import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, readFileSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createHasher } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { AUTH_FILES, passwordAuth, passwordResets, writeAuthScaffold } from '../src/index.ts'
import type { PasswordUser, SessionGuard } from '../src/index.ts'

const hasher = createHasher({ memory: 8192, passes: 1 })

function fakeSession() {
  const logins: PasswordUser[] = []
  const guard = { kind: 'session', authenticate: async () => undefined, login: async (_ctx: HttpContext, user: PasswordUser) => void logins.push(user), logout: async () => undefined } as unknown as SessionGuard<PasswordUser>
  return { guard, logins }
}

describe('password auth', () => {
  it('signs in with Argon2id, gives one error for unknown email and wrong password, and upgrades weak hashes', async () => {
    const weak = createHasher({ memory: 4096, passes: 1 })
    const user = { id: 1, email: 'ann@example.test', passwordHash: await weak.make('correct horse battery') }
    const upgraded: string[] = []
    const { guard, logins } = fakeSession()
    const auth = passwordAuth({ hasher, session: guard, provider: { findByEmail: async (email) => (email === user.email ? user : undefined), updatePasswordHash: async (_u, hash) => void upgraded.push(hash) } })
    const ctx = {} as HttpContext

    assert.equal((await auth.attempt(ctx, ' ANN@example.test ', 'correct horse battery')).id, 1)
    assert.equal(logins.length, 1, 'login() ran (it regenerates the session id)')
    assert.equal(upgraded.length, 1, 'the weaker hash was replaced')
    assert.match(upgraded[0]!, /^\$argon2id\$/)

    const wrong = await auth.attempt(ctx, user.email, 'nope').catch((error: Error) => error.message)
    const unknown = await auth.attempt(ctx, 'who@example.test', 'nope').catch((error: Error) => error.message)
    assert.equal(wrong, unknown, 'the message does not reveal whether the account exists')
  })

  it('unknown emails are checked against a dummy hash made by each instance with its own hasher', async () => {
    const other = createHasher({ memory: 4096, passes: 2 })
    const verified: string[] = []
    const spy = (base: typeof hasher) => ({ ...base, verify: async (hash: string, password: string) => (verified.push(hash), base.verify(hash, password)) })
    const { guard } = fakeSession()
    const provider = { findByEmail: async () => undefined, updatePasswordHash: async () => undefined }
    const ctx = {} as HttpContext
    const first = passwordAuth({ hasher: spy(hasher), session: guard, provider })
    const second = passwordAuth({ hasher: spy(other), session: guard, provider })
    await first.attempt(ctx, 'a@example.test', 'x').catch(() => undefined)
    await second.attempt(ctx, 'b@example.test', 'x').catch(() => undefined)
    assert.match(verified[0]!, /^\$argon2id\$v=19\$m=8192,t=1,p=\d+\$/)
    assert.match(verified[1]!, /^\$argon2id\$v=19\$m=4096,t=2,p=\d+\$/)
  })

  it('reset tokens are single-use, expire, and are stored hashed', async () => {
    let clock = 1_000_000
    const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
    try {
      const resets = passwordResets({ database: () => db, now: () => clock, ttlMs: 60_000 })
      const token = await resets.create('ann@example.test')
      const stored = await db.from('factoria_password_resets').firstOrFail()
      assert.notEqual(stored.token_hash, token, 'only a hash is stored')
      assert.equal(await resets.consume('ann@example.test', 'forged'), false)
      assert.equal(await resets.consume('ann@example.test', token), true)
      assert.equal(await resets.consume('ann@example.test', token), false, 'single use')
      const late = await resets.create('ann@example.test')
      clock += 61_000
      assert.equal(await resets.consume('ann@example.test', late), false, 'expired')
    } finally {
      await db.close()
    }
  })

  it('acceptance: generated login forms allow paste and password managers (WCAG 2.2 SC 3.3.8)', () => {
    for (const [name, source] of Object.entries(AUTH_FILES).filter(([path]) => path.endsWith('.tpl.html'))) {
      assert.doesNotMatch(source, /on(paste|copy|cut|drop)\s*=/i, `${name} must not block paste`)
      assert.doesNotMatch(source, /type="password"[^>]*maxlength/i, `${name} must not cap passwords`)
      for (const input of source.match(/<input[^>]*>/g) ?? []) {
        if (/type="hidden"/.test(input)) continue
        const id = /id="([^"]+)"/.exec(input)?.[1]
        assert.ok(id !== undefined && source.includes(`<label for="${id}">`), `${name}: every field has a real label (${input})`)
        assert.match(input, /autocomplete="(username|current-password|new-password)"/, `${name}: password managers can fill ${input}`)
      }
    }
    assert.match(AUTH_FILES['resources/views/auth/login.tpl.html']!, /autocomplete="current-password"/)
    assert.match(AUTH_FILES['resources/views/auth/reset-password.tpl.html']!, /autocomplete="new-password"/)
  })

  it('make:auth writes every file once and never overwrites', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fct-makeauth-'))
    try {
      const written = writeAuthScaffold(dir)
      assert.equal(written.length, Object.keys(AUTH_FILES).length)
      for (const path of written) assert.ok(existsSync(join(dir, path)))
      assert.throws(() => writeAuthScaffold(dir), { code: 'FCT_E099' })
      assert.equal(readFileSync(join(dir, 'app/auth/routes.ts'), 'utf8'), AUTH_FILES['app/auth/routes.ts'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
