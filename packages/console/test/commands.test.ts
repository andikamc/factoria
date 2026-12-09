import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { ERROR_CODES, explain } from '@factoria-js/core'
import { createKernel } from '../src/kernel.ts'

function createCapture() {
  let buf = ''
  return {
    write(chunk: string) {
      buf += chunk
    },
    get output() {
      return buf
    },
    clear() {
      buf = ''
    },
  }
}

const tmpBase = resolve('packages/console/test/.tmp')

describe('Built-in Inspection and Operations Commands', () => {
  let tmpDir: string

  before(() => {
    mkdirSync(tmpBase, { recursive: true })
    tmpDir = mkdtempSync(resolve(tmpBase, 'commands-'))

    const configPath = resolve(tmpDir, 'factoria.config.ts')
    writeFileSync(
      configPath,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const samplePlugin = definePlugin({
  name: 'test-plugin',
  boot() {},
})

export default defineConfig({
  name: 'test-app',
  config: {
    app: {
      name: 'test-app',
      secretToken: 'super-secret-123',
      apiKey: 'key-abc',
      safeField: 'hello',
    },
  },
  plugins: [samplePlugin()],
})
`,
      'utf8',
    )
  })

  after(() => {
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true })
    }
    try {
      if (existsSync(tmpBase) && readdirSync(tmpBase).length === 0) {
        rmSync(tmpBase, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup races across parallel files
    }
  })

  it('about command prints valid JSON with --json', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['about', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.equal(json.name, 'test-app')
    assert.ok(json.nodeVersion)
    assert.ok(json.apiVersion)
    assert.equal(typeof json.pluginCount, 'number')
    assert.equal(typeof json.bindingCount, 'number')
  })

  it('config:show redacts sensitive keys and prints valid JSON with --json', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['config:show', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.equal(json.app.safeField, 'hello')
    assert.equal(json.app.secretToken, '[REDACTED]')
    assert.equal(json.app.apiKey, '[REDACTED]')
  })

  it('env:check prints ok and valid JSON with --json', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['env:check', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.equal(json.ok, true)
    assert.deepEqual(json.issues, [])
  })

  it('plugin:list prints valid JSON with --json', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['plugin:list', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.ok(Array.isArray(json))
    assert.ok(json.some((p: { name: string }) => p.name === 'test-plugin'))
  })

  it('route:list --json is valid JSON (empty array when no http)', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['route:list', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.ok(Array.isArray(json))
    assert.equal(json.length, 0)
  })

  it('check --deploy fails with missing APP_KEY', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({
      cwd: tmpDir,
      stdout,
      stderr,
      env: { APP_KEY: undefined },
    })

    const code = await kernel.run(['check', '--deploy', '--json'])
    assert.equal(code, 1)
    const json = JSON.parse(stdout.output)
    assert.ok(json.checks)
    const appKeyCheck = json.checks.find((c: { id: string }) => c.id === 'core.app_key')
    assert.ok(appKeyCheck)
    assert.equal(appKeyCheck.status, 'fail')
  })

  it('check --deploy fails with debug in production', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({
      cwd: tmpDir,
      stdout,
      stderr,
      env: {
        APP_KEY: `base64:${Buffer.alloc(32, 1).toString('base64')}`,
        APP_ENV: 'production',
        APP_DEBUG: 'true',
      },
    })

    const code = await kernel.run(['check', '--deploy', '--json'])
    assert.equal(code, 1)
    const json = JSON.parse(stdout.output)
    assert.ok(json.checks)
    const debugCheck = json.checks.find((c: { id: string }) => c.id === 'core.debug_in_production')
    assert.ok(debugCheck)
    assert.equal(debugCheck.status, 'fail')
  })

  it('--skip core.app_key silences the check', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({
      cwd: tmpDir,
      stdout,
      stderr,
      env: { APP_KEY: undefined },
    })

    const code = await kernel.run(['check', '--deploy', '--skip', 'core.app_key', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.ok(json.checks)
    const appKeyCheck = json.checks.find((c: { id: string }) => c.id === 'core.app_key')
    assert.equal(appKeyCheck, undefined)
  })

  it('explain FCT_E001 prints the cycle entry', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['explain', 'FCT_E001', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.equal(json.code, 'FCT_E001')
    assert.equal(json.title, 'Dependency cycle')
    assert.match(json.description, /dependency cycle/)
  })

  it('every ERROR_CODES key has a non-empty explain entry', () => {
    for (const code of Object.keys(ERROR_CODES)) {
      const entry = explain(code)
      assert.ok(entry, `Missing explain entry for ${code}`)
      assert.ok(entry.title.length > 0, `Empty title for ${code}`)
      assert.ok(entry.description.length > 0, `Empty description for ${code}`)
      assert.ok(entry.fix.length > 0, `Empty fix for ${code}`)
    }
  })
})
