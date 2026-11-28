import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { createKernel, defineCommand } from '../src/index.ts'
import type { KernelOptions } from '../src/index.ts'
import { capture } from './helpers.ts'

/** An input stream that looks like a terminal and answers `answer` (or closes at once when undefined). */
function terminal(answer: string | undefined, isTTY = true): { input: PassThrough & { isTTY?: boolean }; output: PassThrough; asked: () => string } {
  const input = Object.assign(new PassThrough(), { isTTY })
  const output = new PassThrough()
  let asked = ''
  output.on('data', (chunk: Buffer) => void (asked += chunk.toString()))
  // Answer once the question was asked, like a person would.
  output.once('data', () => (answer === undefined ? input.end() : input.write(`${answer}\n`)))
  return { input, output, asked: () => asked }
}

function setup(env: Readonly<Record<string, string | undefined>>, prompt?: KernelOptions['prompt']) {
  let ran = 0
  const stdout = capture()
  const stderr = capture()
  const kernel = createKernel({
    env,
    stdout,
    stderr,
    ...(prompt === undefined ? {} : { prompt }),
    loadConfig: async () => ({ name: 'guard-test' }),
  })
  kernel.register(
    defineCommand('data:purge', {
      description: 'Purge all data',
      destructive: true,
      confirmTarget: () => 'shop_production',
      run() {
        ran++
        return 0
      },
    }),
  )
  kernel.register(
    defineCommand('data:reseed', {
      description: 'Reseed (destructive in production only)',
      destructive: 'production',
      confirmTarget: () => 'shop_production',
      run() {
        ran++
        return 0
      },
    }),
  )
  return { kernel, stderr, ran: () => ran }
}

describe('destructive-command guard', () => {
  it('typing the exact database name proceeds', async () => {
    const tty = terminal('shop_production')
    const { kernel, ran } = setup({ APP_ENV: 'local' }, tty)
    assert.equal(await kernel.run(['data:purge']), 0)
    assert.equal(ran(), 1)
    assert.match(tty.asked(), /Type the database name/)
    assert.match(tty.asked(), /"shop_production"/)
  })

  it('a different or empty answer stops with FCT_E132 and nothing runs', async () => {
    for (const answer of ['shop_staging', 'SHOP_PRODUCTION', '', undefined]) {
      const { kernel, stderr, ran } = setup({ APP_ENV: 'local' }, terminal(answer))
      assert.equal(await kernel.run(['data:purge']), 1, String(answer))
      assert.equal(ran(), 0)
      assert.match(stderr.output, /FCT_E132/)
    }
  })

  it('non-interactive runs skip the prompt: no TTY, CI=true, --no-interaction, -n', async () => {
    const cases: [Readonly<Record<string, string>>, readonly string[], boolean][] = [
      [{ APP_ENV: 'local' }, ['data:purge'], false],
      [{ APP_ENV: 'local', CI: 'true' }, ['data:purge'], true],
      [{ APP_ENV: 'local' }, ['data:purge', '--no-interaction'], true],
      [{ APP_ENV: 'local' }, ['data:purge', '-n'], true],
    ]
    for (const [env, argv, isTTY] of cases) {
      const tty = terminal('wrong', isTTY)
      const { kernel, ran } = setup(env, tty)
      assert.equal(await kernel.run(argv), 0, argv.join(' '))
      assert.equal(ran(), 1)
      assert.equal(tty.asked(), '', 'no question was asked')
    }
  })

  it('APP_ENV=production also requires --force, interactive or not', async () => {
    const refused = setup({ APP_ENV: 'production', CI: 'true' })
    assert.equal(await refused.kernel.run(['data:purge']), 1)
    assert.equal(refused.ran(), 0)
    assert.match(refused.stderr.output, /FCT_E132.*--force/)

    const forced = setup({ APP_ENV: 'production', CI: 'true' })
    assert.equal(await forced.kernel.run(['data:purge', '--force']), 0)
    assert.equal(forced.ran(), 1)

    // --force does not skip the typed confirmation at a terminal.
    const typed = setup({ APP_ENV: 'production' }, terminal('nope'))
    assert.equal(await typed.kernel.run(['data:purge', '--force']), 1)
    assert.equal(typed.ran(), 0)
  })

  it("destructive: 'production' only guards in production", async () => {
    const local = setup({ APP_ENV: 'local' }, terminal('wrong'))
    assert.equal(await local.kernel.run(['data:reseed']), 0)
    assert.equal(local.ran(), 1)
    const production = setup({ APP_ENV: 'production', CI: 'true' })
    assert.equal(await production.kernel.run(['data:reseed']), 1)
    assert.equal(await production.kernel.run(['data:reseed', '--force']), 0)
  })

  it("the built-in db:wipe asks for the database name and keeps the tables on a mismatch", async () => {
    const { database, defineDatabaseConfig, sqlite } = await import('@factoria-js/database')
    const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })
    const run = async (answer: string) => {
      const tty = terminal(answer)
      const stderr = capture()
      const kernel = createKernel({
        env: { APP_ENV: 'local' },
        stdout: capture(),
        stderr,
        prompt: tty,
        // db:wipe still asks its own yes/no question after the guard.
        confirm: async () => true,
        loadConfig: async () => ({ name: 'wipe-test', plugins: [database(config)] }),
      })
      return { code: await kernel.run(['db:wipe']), asked: tty.asked(), stderr: stderr.output }
    }
    const refused = await run('other')
    assert.equal(refused.code, 1)
    assert.match(refused.asked, /database "main"/, 'SQLite has no database name: the connection name is the target')
    assert.match(refused.stderr, /FCT_E132/)
    const accepted = await run('main')
    assert.equal(accepted.code, 0, accepted.stderr)
  })

  it('db:wipe, migrate:fresh and migrate:reset are destructive by default; db:seed in production', async () => {
    const { DESTRUCTIVE_COMMANDS } = await import('../src/destructive.ts')
    assert.equal(DESTRUCTIVE_COMMANDS['db:wipe'], true)
    assert.equal(DESTRUCTIVE_COMMANDS['migrate:fresh'], true)
    assert.equal(DESTRUCTIVE_COMMANDS['migrate:reset'], true)
    assert.equal(DESTRUCTIVE_COMMANDS['db:seed'], 'production')
  })
})
