import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, afterEach, describe, it } from 'node:test'
import type { ChildProcess } from 'node:child_process'
import { setSpawner, serveArgs } from '../src/commands/serve.ts'
import type { Spawner } from '../src/commands/serve.ts'
import { createKernel } from '../src/kernel.ts'

const tmpBase = resolve('packages/console/test/.tmp')

function capture() {
  let buf = ''
  return { write: (chunk: string) => void (buf += chunk), get output() { return buf } }
}

/** A fake child that exits with `code` on the next tick, recording how it was spawned. */
function fakeSpawner(code: number, calls: { command: string; args: readonly string[]; cwd: unknown; env: unknown }[]): Spawner {
  return (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env })
    const child = new EventEmitter() as unknown as ChildProcess
    ;(child as unknown as { kill: () => boolean }).kill = () => true
    setImmediate(() => child.emit('exit', code, null))
    return child
  }
}

describe('fct serve', () => {
  const dirs: string[] = []
  let restore: Spawner | undefined

  function project(files: Readonly<Record<string, string>>): string {
    mkdirSync(tmpBase, { recursive: true })
    const dir = mkdtempSync(resolve(tmpBase, 'serve-'))
    dirs.push(dir)
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(resolve(dir, name, '..'), { recursive: true })
      writeFileSync(resolve(dir, name), content)
    }
    return dir
  }

  afterEach(() => {
    if (restore !== undefined) setSpawner(restore)
    restore = undefined
  })

  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    if (existsSync(tmpBase) && readdirSync(tmpBase).length === 0) rmSync(tmpBase, { recursive: true, force: true })
  })

  it('runs the default entry with node --watch and the app folders as watch paths', async () => {
    const dir = project({
      'factoria.config.ts': `export default { name: 'serve-app' }\n`,
      'bin/server.ts': `console.log('server')\n`,
      'routes/api.ts': `export {}\n`,
    })
    const calls: Parameters<typeof fakeSpawner>[1] = []
    restore = setSpawner(fakeSpawner(0, calls))
    const stdout = capture()
    const code = await createKernel({ cwd: dir, stdout, stderr: capture() }).run(['serve', '--watch', '--json'])
    assert.equal(code, 0)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.command, process.execPath)
    assert.deepEqual(calls[0]?.args, ['--watch', '--watch-preserve-output', `--watch-path=${resolve(dir, 'factoria.config.ts')}`, `--watch-path=${resolve(dir, 'routes')}`, resolve(dir, 'bin/server.ts')])
    assert.equal(calls[0]?.cwd, dir)
    const env = calls[0]?.env as Record<string, string> | undefined
    assert.equal(env?.APP_ENV, process.env.APP_ENV ?? 'local', 'serve defaults APP_ENV to local')
    assert.equal(JSON.parse(stdout.output).watch, true)
  })

  it('uses "entry" from factoria.config.ts, runs once without --watch, and returns the child exit code', async () => {
    const dir = project({
      'factoria.config.ts': `export default { name: 'serve-app', entry: 'src/main.ts' }\n`,
      'src/main.ts': `console.log('main')\n`,
    })
    const calls: Parameters<typeof fakeSpawner>[1] = []
    restore = setSpawner(fakeSpawner(3, calls))
    const code = await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['serve'])
    assert.equal(code, 3)
    assert.deepEqual(calls[0]?.args, [resolve(dir, 'src/main.ts')])
  })

  it('fails with FCT_E061 when the entry does not exist, without spawning', async () => {
    const dir = project({ 'factoria.config.ts': `export default { name: 'serve-app' }\n` })
    const calls: Parameters<typeof fakeSpawner>[1] = []
    restore = setSpawner(fakeSpawner(0, calls))
    const stderr = capture()
    const code = await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['serve', '--entry', 'missing.ts'])
    assert.equal(code, 1)
    assert.match(stderr.output, /FCT_E061: Server entry "missing\.ts" was not found/)
    assert.equal(calls.length, 0)
  })

  it('passes .env and .env.<APP_ENV> to node when they exist, in that order, and never an unsafe APP_ENV', async () => {
    const dir = project({
      'factoria.config.ts': `export default { name: 'serve-app' }\n`,
      'bin/server.ts': `console.log('server')\n`,
      '.env': 'PORT=4000\n',
      '.env.local': 'PORT=4001\n',
    })
    assert.deepEqual(serveArgs(dir, resolve(dir, 'bin/server.ts'), false, 'local'), [`--env-file=${resolve(dir, '.env')}`, `--env-file=${resolve(dir, '.env.local')}`, resolve(dir, 'bin/server.ts')])
    assert.deepEqual(serveArgs(dir, resolve(dir, 'bin/server.ts'), false, 'staging'), [`--env-file=${resolve(dir, '.env')}`, resolve(dir, 'bin/server.ts')], 'a missing .env.staging is skipped')
    assert.deepEqual(serveArgs(dir, resolve(dir, 'bin/server.ts'), false, '../../etc/passwd'), [`--env-file=${resolve(dir, '.env')}`, resolve(dir, 'bin/server.ts')], 'APP_ENV is never a path')
  })

  it('a real server started this way reads PORT from .env, and the shell still wins', async () => {
    const dir = project({ '.env': 'FROM_FILE=env\nBOTH=file\n', '.env.local': 'FROM_FILE=local\n', 'print.mjs': 'console.log(JSON.stringify({ a: process.env.FROM_FILE, b: process.env.BOTH }))\n' })
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync(process.execPath, serveArgs(dir, resolve(dir, 'print.mjs'), false, 'local'), { env: { ...process.env, BOTH: 'shell' }, encoding: 'utf8' })
    assert.deepEqual(JSON.parse(out), { a: 'local', b: 'shell' })
  })

  it('serveArgs adds no watch flags without --watch', () => {
    assert.deepEqual(serveArgs('/nowhere', '/nowhere/bin/server.ts', false), ['/nowhere/bin/server.ts'])
  })
})
