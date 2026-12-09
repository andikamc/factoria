import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { createKernel } from '../src/kernel.ts'

// Inside the package, so the config's `@factoria-js/core` import resolves through node_modules.
const tmpBase = resolve('packages/console/test/.tmp')

function createCapture() {
  let buf = ''
  return {
    write(chunk: string) {
      buf += chunk
    },
    get output() {
      return buf
    },
  }
}

const SOURCE = `import { defineConfig, defineEnv, Env } from '@factoria-js/core'

export default defineConfig({
  name: 'env-example-app',
  env: defineEnv({
    PORT: Env.number({ default: 3000, int: true, description: 'HTTP port', group: 'server' }),
    HOSTS: Env.list({ default: ['a', 'b'], group: 'server' }),
    APP_KEY: Env.secret({ description: 'Signing key', group: 'security' }),
    DEBUG: Env.boolean({ default: false, optional: true }),
    MODE: Env.enum(['fast', 'slow'], { default: 'fast', description: 'Run mode' }),
    EXTRA: Env.json({ default: { a: 1 } }),
  }),
})
`

const EXPECTED = `# optional
DEBUG=false
# Run mode
# one of: fast, slow
MODE=fast
EXTRA={"a":1}

# ── server ──
# HTTP port
PORT=3000
HOSTS=a,b

# ── security ──
# Signing key
APP_KEY=
`

describe('fct env:example', () => {
  const dirs: string[] = []
  function makeDir(prefix: string): string {
    mkdirSync(tmpBase, { recursive: true })
    const dir = mkdtempSync(resolve(tmpBase, prefix))
    dirs.push(dir)
    writeFileSync(resolve(dir, 'factoria.config.ts'), SOURCE, 'utf8')
    return dir
  }
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  it('writes .env.example with groups, descriptions, defaults, secrets and choices', async () => {
    const dir = makeDir('env-example-write-')
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await createKernel({ cwd: dir, stdout, stderr, env: {} }).run(['env:example'])
    assert.equal(code, 0, stderr.output)
    const written = readFileSync(resolve(dir, '.env.example'), 'utf8')
    assert.equal(written.startsWith(EXPECTED), true, written)
    assert.equal(written.endsWith('\n'), true)
    assert.match(written, /# optional\nDEBUG=false/)
    assert.match(written, /EXTRA=\{"a":1\}/)
  })

  it('refuses to overwrite an existing .env.example without --force', async () => {
    const dir = makeDir('env-example-refuse-')
    writeFileSync(resolve(dir, '.env.example'), 'KEEP=1\n', 'utf8')
    const stderr = createCapture()
    const code = await createKernel({ cwd: dir, stdout: createCapture(), stderr, env: {} }).run(['env:example'])
    assert.equal(code, 1)
    assert.match(stderr.output, /FCT_E099/)
    assert.equal(readFileSync(resolve(dir, '.env.example'), 'utf8'), 'KEEP=1\n')
  })

  it('overwrites with --force', async () => {
    const dir = makeDir('env-example-force-')
    writeFileSync(resolve(dir, '.env.example'), 'KEEP=1\n', 'utf8')
    const code = await createKernel({ cwd: dir, stdout: createCapture(), stderr: createCapture(), env: {} }).run(['env:example', '--force'])
    assert.equal(code, 0)
    assert.match(readFileSync(resolve(dir, '.env.example'), 'utf8'), /PORT=3000/)
  })

  it('--stdout prints the file and writes nothing', async () => {
    const dir = makeDir('env-example-stdout-')
    const stdout = createCapture()
    const code = await createKernel({ cwd: dir, stdout, stderr: createCapture(), env: {} }).run(['env:example', '--stdout'])
    assert.equal(code, 0)
    assert.match(stdout.output, /# ── server ──\n# HTTP port\nPORT=3000/)
    assert.equal(stdout.output.includes('# ── security ──'), true)
    assert.throws(() => readFileSync(resolve(dir, '.env.example'), 'utf8'), { code: 'ENOENT' })
  })

  it('--check exits 0 when every declared key is present, extra keys allowed', async () => {
    const dir = makeDir('env-example-check-ok-')
    writeFileSync(resolve(dir, '.env.example'), 'PORT=1\nHOSTS=\nAPP_KEY=\nDEBUG=\nMODE=\nEXTRA=\nEXTRA_KEY=1\n', 'utf8')
    const stdout = createCapture()
    const code = await createKernel({ cwd: dir, stdout, stderr: createCapture(), env: {} }).run(['env:example', '--check'])
    assert.equal(code, 0)
    assert.equal(stdout.output, 'ok\n')
  })

  it('--check exits 1 and lists every missing key, writing nothing', async () => {
    const dir = makeDir('env-example-check-fail-')
    writeFileSync(resolve(dir, '.env.example'), 'PORT=1\n', 'utf8')
    const stderr = createCapture()
    const code = await createKernel({ cwd: dir, stdout: createCapture(), stderr, env: {} }).run(['env:example', '--check'])
    assert.equal(code, 1)
    for (const key of ['HOSTS', 'APP_KEY', 'DEBUG', 'MODE', 'EXTRA']) assert.match(stderr.output, new RegExp(`missing: ${key}\\n`))
    assert.equal(readFileSync(resolve(dir, '.env.example'), 'utf8'), 'PORT=1\n')
  })

  it('--include-core writes core variables under # ── App ── with no secret values', async () => {
    const dir = makeDir('env-example-core-')
    writeFileSync(resolve(dir, 'factoria.config.ts'), `import { defineConfig } from '@factoria-js/core'\nexport default defineConfig({ name: 'core-only' })\n`, 'utf8')
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await createKernel({
      cwd: dir,
      stdout,
      stderr,
      env: { APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', APP_PREVIOUS_KEYS: 'base64:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=' },
    }).run(['env:example', '--include-core'])
    assert.equal(code, 0, stderr.output)
    const written = readFileSync(resolve(dir, '.env.example'), 'utf8')
    assert.match(written, /^# ── App ──$/m)
    assert.match(written, /^APP_ENV=local$/m)
    assert.match(written, /^APP_DEBUG=$/m)
    assert.match(written, /^APP_KEY=$/m)
    assert.match(written, /^APP_PREVIOUS_KEYS=$/m)
    assert.doesNotMatch(written, /AAAA|BBBB/)
  })

  it('--include-core merges with app env without duplicating keys already declared by the app', async () => {
    const dir = makeDir('env-example-core-merge-')
    const stdout = createCapture()
    const code = await createKernel({ cwd: dir, stdout, stderr: createCapture(), env: {} }).run(['env:example', '--include-core', '--stdout'])
    assert.equal(code, 0)
    assert.match(stdout.output, /^# ── App ──$/m)
    assert.match(stdout.output, /^APP_ENV=local$/m)
    assert.match(stdout.output, /^APP_DEBUG=$/m)
    assert.match(stdout.output, /^APP_PREVIOUS_KEYS=$/m)
    assert.match(stdout.output, /^# ── security ──\n# Signing key\nAPP_KEY=$/m)
    assert.equal(stdout.output.match(/^APP_KEY=/gm)?.length, 1)
  })
})
