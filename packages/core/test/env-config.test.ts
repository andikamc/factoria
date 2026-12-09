import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import './augment.ts'
import { Env, FactoriaError, config, createApp, createConfigRepository, defineEnv, loadConfigDir, loadEnv, mergeConfig } from '../src/index.ts'

const dirs: string[] = []
async function tempDir(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'factoria-core-'))
  dirs.push(dir)
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), content)
  }
  return dir
}
after(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('validated env', () => {
  const definition = defineEnv({
    PORT: Env.number({ default: 3333, int: true, min: 1, max: 65535 }),
    APP_KEY: Env.secret({ minLength: 10 }),
    DATABASE_URL: Env.url({ protocols: ['postgres'] }),
    DEBUG: Env.boolean({ default: false }),
    MODE: Env.enum(['fast', 'slow'], { default: 'fast' }),
    NAME: Env.string({ optional: true }),
  })

  it('reports every issue in one FCT_E010 and never prints secret values', async () => {
    const dir = await tempDir({ '.env': 'DATABASE_URL=not a url\nAPP_KEY=short\nPORT=abc\n' })
    try {
      loadEnv(definition, { rootDir: dir, processEnv: {} })
      assert.fail('expected loadEnv to throw')
    } catch (error) {
      assert.ok(error instanceof FactoriaError)
      assert.equal(error.code, 'FCT_E010')
      assert.match(error.message, /APP_KEY: must be at least 10 characters/)
      assert.match(error.message, /DATABASE_URL: must be a valid URL/)
      assert.match(error.message, /PORT: must be a number/)
      assert.ok(!error.message.includes('short'))
      assert.deepEqual(
        (error.meta.issues as { key: string }[]).map((issue) => issue.key),
        ['PORT', 'APP_KEY', 'DATABASE_URL'],
      )
    }
  })

  it('reports a missing APP_KEY and a malformed DATABASE_URL together', async () => {
    const dir = await tempDir()
    await assert.rejects(
      async () => loadEnv(definition, { rootDir: dir, processEnv: { DATABASE_URL: '::nope' } }),
      (error: unknown) => {
        assert.ok(error instanceof FactoriaError)
        assert.match(error.message, /APP_KEY: APP_KEY is required/)
        assert.match(error.message, /DATABASE_URL: must be a valid URL/)
        return true
      },
    )
  })

  it('applies .env, then .env.[APP_ENV], then the process environment', async () => {
    const dir = await tempDir({
      '.env': 'PORT=1000\nAPP_KEY=base-key-123456\nDATABASE_URL=postgres://base/db\nMODE=slow\n',
      '.env.production': 'PORT=2000\nAPP_KEY=prod-key-123456\n',
    })
    const fromFiles = loadEnv(definition, { rootDir: dir, processEnv: { APP_ENV: 'production' } })
    assert.equal(fromFiles.PORT, 2000)
    assert.equal(fromFiles.APP_KEY, 'prod-key-123456')
    assert.equal(fromFiles.MODE, 'slow')
    assert.equal(fromFiles.NAME, undefined)
    const processWins = loadEnv(definition, { rootDir: dir, appEnv: 'production', processEnv: { PORT: '3000' } })
    assert.equal(processWins.PORT, 3000)
    const noFiles = loadEnv(definition, { rootDir: dir, files: false, processEnv: { APP_KEY: 'only-from-process', DATABASE_URL: 'postgres://x/y' } })
    assert.equal(noFiles.PORT, 3333)
  })

  it('returns a frozen, prototype-less object', async () => {
    const dir = await tempDir()
    const values = loadEnv(definition, { rootDir: dir, processEnv: { APP_KEY: 'abcdefghijk', DATABASE_URL: 'postgres://h/db' } })
    assert.equal(Object.getPrototypeOf(values), null)
    assert.ok(Object.isFrozen(values))
  })

  it('parses booleans, enums and url protocols', async () => {
    const dir = await tempDir()
    const base = { APP_KEY: 'abcdefghijk', DATABASE_URL: 'postgres://h/db' }
    for (const [raw, expected] of [['yes', true], ['0', false], ['TRUE', true], ['no', false]] as const) {
      assert.equal(loadEnv(definition, { rootDir: dir, processEnv: { ...base, DEBUG: raw } }).DEBUG, expected)
    }
    assert.throws(() => loadEnv(definition, { rootDir: dir, processEnv: { ...base, DEBUG: 'maybe' } }), { code: 'FCT_E010', message: /DEBUG/ })
    assert.throws(() => loadEnv(definition, { rootDir: dir, processEnv: { ...base, MODE: 'x' } }), { message: /MODE: must be one of: fast, slow/ })
    assert.throws(() => loadEnv(definition, { rootDir: dir, processEnv: { ...base, DATABASE_URL: 'mysql://h/db' } }), { message: /protocols: postgres/ })
  })

  it('refuses an APP_ENV that could escape the root directory', async () => {
    const dir = await tempDir()
    assert.throws(() => loadEnv(definition, { rootDir: dir, appEnv: '../etc', processEnv: {} }), { code: 'FCT_E010' })
  })

  it('createApp({ env }) fails register() on invalid env and does not start', async () => {
    const dir = await tempDir()
    const app = createApp({ rootDir: dir, env: definition, processEnv: {} })
    await assert.rejects(app.register(), { code: 'FCT_E010' })
    assert.equal(app.state, 'created')
  })
})

describe('env rule metadata', () => {
  it('carries description and group when given, and omits them otherwise', () => {
    const rules = {
      PORT: Env.number({ default: 3000, description: 'HTTP port', group: 'server' }),
      MODE: Env.enum(['a', 'b'], { description: 'run mode' }),
      APP_KEY: Env.secret({ group: 'security' }),
      HOSTS: Env.list({ group: 'server' }),
      PLAIN: Env.string({ default: 'x' }),
    }
    assert.equal(rules.PORT.description, 'HTTP port')
    assert.equal(rules.PORT.group, 'server')
    assert.equal(rules.MODE.description, 'run mode')
    assert.equal(rules.MODE.group, undefined)
    assert.equal(rules.APP_KEY.group, 'security')
    assert.equal(rules.APP_KEY.description, undefined)
    assert.equal(rules.HOSTS.group, 'server')
    assert.equal('description' in rules.PLAIN, false)
    assert.equal('group' in rules.PLAIN, false)
  })

  it('keeps parsing unchanged when metadata is given', () => {
    const port = Env.number({ default: 3000, int: true, min: 1, max: 65535, description: 'HTTP port', group: 'server' })
    assert.deepEqual(port.parse(undefined, 'PORT'), { ok: true, value: 3000 })
    assert.deepEqual(port.parse('70000', 'PORT'), { ok: false, message: 'must be at most 65535' })
    assert.deepEqual(port.parse('8080', 'PORT'), { ok: true, value: 8080 })
    const plain = Env.number({ default: 3000, int: true, min: 1, max: 65535 })
    assert.deepEqual(plain.parse('70000', 'PORT'), port.parse('70000', 'PORT'))
  })
})

describe('config', () => {
  it('merges deeply, later sources winning, into a frozen prototype-less tree', () => {
    const repository = createConfigRepository(mergeConfig({ database: { default: 'pg', pool: { max: 5 } } }, { database: { pool: { max: 10 } } }))
    assert.equal(repository.get('database.pool.max'), 10)
    assert.equal(repository.get('database.default'), 'pg')
    assert.equal(repository.has('database.pool'), true)
    assert.equal(repository.has('database.nope'), false)
    const all = repository.all()
    assert.equal(Object.getPrototypeOf(all), null)
    assert.ok(Object.isFrozen(all))
    assert.ok(Object.isFrozen(all.database))
    assert.throws(() => {
      ;(all as Record<string, unknown>).extra = 1
    }, TypeError)
  })

  it('rejects __proto__, constructor and prototype keys with FCT_E011', () => {
    assert.throws(() => mergeConfig(JSON.parse('{"__proto__":{"polluted":true}}')), { code: 'FCT_E011', message: /__proto__/ })
    assert.throws(() => createConfigRepository(JSON.parse('{"a":{"constructor":{"x":1}}}')), { code: 'FCT_E011', message: /a\.constructor/ })
    assert.throws(() => mergeConfig({ prototype: 1 }), { code: 'FCT_E011' })
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })

  it('does not alias the caller input', () => {
    const input = { a: { b: 1 } }
    const repository = createConfigRepository(input)
    input.a.b = 2
    assert.equal(repository.raw('a.b'), 1)
  })

  it('loadConfigDir() imports config/*.ts sorted under the file base name', async () => {
    const dir = await tempDir({
      'config/database.ts': "export default { default: 'pg', pool: { max: 7 } }\n",
      'config/app.ts': "export default { name: 'demo', debug: true }\n",
      'config/notes.txt': 'ignored',
    })
    const tree = await loadConfigDir(dir)
    assert.deepEqual(Object.keys(tree), ['app', 'database'])
    assert.equal((tree.database as { pool: { max: number } }).pool.max, 7)
    assert.deepEqual(Object.keys(await loadConfigDir(await tempDir())), [])
  })

  it('rejects a config file without an object default export', async () => {
    const dir = await tempDir({ 'config/bad.ts': 'export default 5\n' })
    await assert.rejects(loadConfigDir(dir), { code: 'FCT_E011' })
  })

  it('config() reads the repository of the registered application', async () => {
    const dir = await tempDir({ 'config/app.ts': "export default { name: 'from-file', debug: false }\n" })
    const app = createApp({ rootDir: dir, processEnv: {}, config: { app: { debug: true }, database: { default: 'sqlite', pool: { max: 2 } } } })
    await app.register()
    assert.equal(config('app.name'), 'from-file')
    assert.equal(config('app.debug'), true)
    assert.equal(app.config.get('database.pool.max'), 2)
  })
})
