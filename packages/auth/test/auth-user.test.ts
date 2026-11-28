import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { EventEmitter } from 'node:events'
import { createHasher } from '@factoria-js/core'
import { auth } from '../src/index.ts'
import type { AuthUser, UserProvider } from '../src/index.ts'
import { AUTH_USER_FLAGS, runAuthUser } from '../src/auth-user-command.ts'

interface Created {
  readonly email: string
  readonly name?: string
  readonly passwordHash: string
}

/** Lets `runAuthUser` finish its awaits and attach its stdin listeners before the fake input emits. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

function createProvider(options: { withCreate?: boolean } = {}) {
  const created: Created[] = []
  const provider: UserProvider = {
    findById: () => Promise.resolve(undefined),
    ...(options.withCreate === false
      ? {}
      : {
          create: async (input: Created): Promise<AuthUser> => {
            created.push(input)
            return { id: created.length }
          },
        }),
  }
  return { provider, created }
}

/** A fake stdin: `isTTY`, a `setRawMode` spy, and `push()` / `end()` that emit like a real stream. */
class FakeInput extends EventEmitter {
  readonly isTTY: boolean
  readonly rawModes: boolean[] = []
  constructor(isTTY: boolean) {
    super()
    this.isTTY = isTTY
  }
  setRawMode(mode: boolean) {
    this.rawModes.push(mode)
  }
  setEncoding() {}
  resume() {}
  pause() {}
  push(text: string) {
    this.emit('data', text)
  }
  end(text = '') {
    if (text !== '') this.emit('data', text)
    this.emit('end')
  }
}

/** Collects what the command prints; the typed password must never appear here. */
function sink() {
  const chunks: string[] = []
  return { write: (chunk: string) => void chunks.push(chunk), text: () => chunks.join('') }
}

function context(overrides: { email?: string; name?: string; passwordStdin?: boolean; provider?: UserProvider; withUsers?: boolean }) {
  const messages: { kind: string; text: string }[] = []
  const hasher = createHasher({ memory: 8192, passes: 1 })
  const app = {
    container: {
      has: (key: string) => key === 'auth.users' && overrides.withUsers !== false,
      make: (key: string) => (key === 'auth.users' ? overrides.provider : hasher),
    },
  }
  return {
    messages,
    context: {
      flags: { email: overrides.email, name: overrides.name, 'password-stdin': overrides.passwordStdin ?? false },
      output: {
        success: (text: string) => void messages.push({ kind: 'success', text }),
        error: (text: string) => void messages.push({ kind: 'error', text }),
        result: (data: unknown) => void messages.push({ kind: 'result', text: JSON.stringify(data) }),
      },
      app: async () => app as never,
    },
  }
}

describe('auth:user', () => {
  it('creates a user from --password-stdin and stores a hash that verifies', async () => {
    const { provider, created } = createProvider()
    const { context: ctx, messages } = context({ email: 'ann@example.test', name: 'Ann', passwordStdin: true, provider })
    const stdin = new FakeInput(false)
    const out = sink()
    const pending = runAuthUser(ctx, stdin as never, out)
    await settle()
    stdin.end('correct horse battery\n')
    assert.equal(await pending, 0)
    assert.equal(created.length, 1)
    assert.equal(created[0]!.email, 'ann@example.test')
    assert.equal(created[0]!.name, 'Ann')
    assert.equal(await createHasher({ memory: 8192, passes: 1 }).verify(created[0]!.passwordHash, 'correct horse battery'), true)
    assert.ok(messages.some((m) => m.kind === 'success' && m.text === 'Created user 1'))
    assert.ok(messages.some((m) => m.kind === 'result' && m.text === '{"id":1}'))
    assert.ok(!JSON.stringify(messages).includes('correct horse'))
    assert.equal(out.text(), '')
  })

  it('strips exactly one trailing CRLF from stdin', async () => {
    const { provider, created } = createProvider()
    const { context: ctx } = context({ email: 'a@example.test', passwordStdin: true, provider })
    const stdin = new FakeInput(false)
    const pending = runAuthUser(ctx, stdin as never, sink())
    await settle()
    stdin.end('longpassword\r\n')
    await pending
    assert.equal(await createHasher({ memory: 8192, passes: 1 }).verify(created[0]!.passwordHash, 'longpassword'), true)
  })

  it('refuses a TTY prompt whose two entries differ, and creates nothing', async () => {
    const { provider, created } = createProvider()
    const { context: ctx, messages } = context({ email: 'ann@example.test', provider })
    const stdin = new FakeInput(true)
    const out = sink()
    const pending = runAuthUser(ctx, stdin as never, out)
    await settle()
    stdin.push('correct horse\r')
    await settle()
    stdin.push('correct hors3\r')
    assert.equal(await pending, 1)
    assert.equal(created.length, 0)
    assert.ok(messages.some((m) => m.kind === 'error' && m.text.includes('do not match')))
    assert.ok(!out.text().includes('correct'))
    assert.deepEqual(stdin.rawModes, [true, false, true, false])
  })

  it('handles Backspace and writes no typed characters to the output', async () => {
    const { provider, created } = createProvider()
    const { context: ctx } = context({ email: 'ann@example.test', provider })
    const stdin = new FakeInput(true)
    const out = sink()
    const pending = runAuthUser(ctx, stdin as never, out)
    await settle()
    stdin.push('correct horseX\u007f\r')
    await settle()
    stdin.push('correct horse\r')
    assert.equal(await pending, 0)
    assert.equal(await createHasher({ memory: 8192, passes: 1 }).verify(created[0]!.passwordHash, 'correct horse'), true)
    assert.equal(out.text(), 'Password: \nRepeat password: \n')
  })

  it('exits 130 on Ctrl+C and always restores raw mode', async () => {
    const { provider, created } = createProvider()
    const { context: ctx } = context({ email: 'ann@example.test', provider })
    const stdin = new FakeInput(true)
    const pending = runAuthUser(ctx, stdin as never, sink())
    await settle()
    stdin.push('abc\u0003')
    assert.equal(await pending, 130)
    assert.equal(created.length, 0)
    assert.equal(stdin.rawModes.at(-1), false)
  })

  it('refuses a password shorter than 8 characters and creates nothing', async () => {
    const { provider, created } = createProvider()
    const { context: ctx, messages } = context({ email: 'ann@example.test', passwordStdin: true, provider })
    const stdin = new FakeInput(false)
    const pending = runAuthUser(ctx, stdin as never, sink())
    await settle()
    stdin.end('short7x\n')
    assert.equal(await pending, 1)
    assert.equal(created.length, 0)
    assert.ok(messages.some((m) => m.kind === 'error' && m.text.includes('at least 8')))
  })

  it('refuses when the provider has no create(), with the configuration message', async () => {
    const { provider } = createProvider({ withCreate: false })
    const { context: ctx, messages } = context({ email: 'ann@example.test', passwordStdin: true, provider })
    assert.equal(await runAuthUser(ctx, new FakeInput(false) as never, sink()), 1)
    assert.ok(messages.some((m) => m.kind === 'error' && m.text === 'auth({ users }) needs a provider with create(): add create() to the provider you pass as `users`.'))
  })

  it('refuses when auth.users is not bound at all', async () => {
    const { context: ctx, messages } = context({ email: 'ann@example.test', passwordStdin: true, withUsers: false })
    assert.equal(await runAuthUser(ctx, new FakeInput(false) as never, sink()), 1)
    assert.ok(messages.some((m) => m.kind === 'error' && m.text.startsWith('auth({ users }) needs a provider with create()')))
  })

  it('refuses without a TTY and without --password-stdin', async () => {
    const { provider, created } = createProvider()
    const { context: ctx, messages } = context({ email: 'ann@example.test', provider })
    assert.equal(await runAuthUser(ctx, new FakeInput(false) as never, sink()), 1)
    assert.equal(created.length, 0)
    assert.ok(messages.some((m) => m.text === 'Pass the password on stdin with --password-stdin, or run in a terminal.'))
  })

  it('declares no password flag', () => {
    assert.equal('password' in AUTH_USER_FLAGS, false)
    assert.equal('password-stdin' in AUTH_USER_FLAGS, true)
  })
})

describe('auth({ users }) binding', () => {
  it('accepts the users option without changing the guard checks', () => {
    const { provider } = createProvider()
    assert.doesNotThrow(() => auth({ guards: {}, default: 'web', users: provider }))
  })
})
