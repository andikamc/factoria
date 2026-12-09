import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { defineCommand } from '../src/command.ts'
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

describe('Kernel', () => {
  let tmpDir: string

  before(() => {
    mkdirSync(tmpBase, { recursive: true })
    tmpDir = mkdtempSync(resolve(tmpBase, 'kernel-'))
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

  it('runs --help and lists built-in commands', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['--help'])
    assert.equal(code, 0)
    assert.match(stdout.output, /about/)
    assert.match(stdout.output, /check/)
    assert.match(stdout.output, /config:show/)
    assert.match(stdout.output, /explain/)
    assert.match(stdout.output, /route:list/)
  })

  it('lists plugin commands from app.extensions in fct --help', async () => {
    const pluginDir = mkdtempSync(resolve(tmpBase, 'plugin-help-'))
    const configPath = resolve(pluginDir, 'factoria.config.ts')
    writeFileSync(
      configPath,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const samplePlugin = definePlugin({
  name: 'sample-plugin',
  boot({ extend }) {
    extend.command({
      name: 'sample:hello',
      description: 'Sample plugin command',
    })
  },
})

export default defineConfig({
  plugins: [samplePlugin()],
})
`,
      'utf8',
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: pluginDir, stdout, stderr })

    const code = await kernel.run(['--help'])
    assert.equal(code, 0)
    assert.match(stdout.output, /sample:hello/)
    assert.match(stdout.output, /Sample plugin command/)

    rmSync(pluginDir, { recursive: true, force: true })
  })

  it('handles unknown command with exit 1 and FCT_E060', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const code = await kernel.run(['unknown:cmd', '--json'])
    assert.equal(code, 1)
    assert.match(stderr.output, /FCT_E060/)
    const parsed = JSON.parse(stdout.output)
    assert.equal(parsed.error.code, 'FCT_E060')
  })

  it('emits command:before and command:after hooks when app boots', async () => {
    const hookDir = mkdtempSync(resolve(tmpBase, 'hook-'))
    const events: string[] = []

    const configPath = resolve(hookDir, 'factoria.config.ts')
    writeFileSync(
      configPath,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const hookPlugin = definePlugin({
  name: 'hook-plugin',
  boot({ hooks }) {
    hooks.on('command:before', (cmd) => {
      // @ts-ignore
      globalThis.testEvents.push('before:' + cmd.name)
    })
    hooks.on('command:after', (cmd, exitCode) => {
      // @ts-ignore
      globalThis.testEvents.push('after:' + cmd.name + ':' + exitCode)
    })
  },
})

export default defineConfig({
  plugins: [hookPlugin()],
})
`,
      'utf8',
    )

    // @ts-ignore
    globalThis.testEvents = events

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: hookDir, stdout, stderr })

    const testCmd = defineCommand('test:hook', {
      description: 'Hook test',
      async run({ app }) {
        await app()
        return 0
      },
    })
    kernel.register(testCmd)

    const code = await kernel.run(['test:hook'])
    assert.equal(code, 0)
    assert.deepEqual(events, ['before:test:hook', 'after:test:hook:0'])

    // @ts-ignore
    delete globalThis.testEvents
    rmSync(hookDir, { recursive: true, force: true })
  })
})
