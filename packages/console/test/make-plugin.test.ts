import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createKernel } from '../src/kernel.ts'

const execFileAsync = promisify(execFile)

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

describe('make:plugin command', () => {
  let tmpDir: string

  before(() => {
    mkdirSync(tmpBase, { recursive: true })
    tmpDir = mkdtempSync(resolve(tmpBase, 'make-plugin-'))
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

  it('generates files and the generated test passes when run via node --test', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const targetDir = resolve(tmpDir, 'plugins', 'audit')
    const code = await kernel.run([
      'make:plugin',
      '@acme/audit',
      '--dir',
      targetDir,
      '--json',
    ])

    assert.equal(code, 0)
    assert.equal(stderr.output, '')

    const testFile = resolve(targetDir, 'test/plugin.test.ts')
    assert.ok(existsSync(resolve(targetDir, 'package.json')))
    assert.ok(existsSync(resolve(targetDir, 'src/index.ts')))
    assert.ok(existsSync(testFile))
    assert.ok(existsSync(resolve(targetDir, 'README.md')))

    // Run the generated test with node --test from inside the repo
    const childEnv = { ...process.env }
    delete childEnv.NODE_TEST_CONTEXT
    delete childEnv.NODE_TEST_WORKER_ID
    const result = await execFileAsync(process.execPath, ['--test', testFile], { env: childEnv })
    assert.match(result.stdout, /ℹ pass 1/)
    assert.match(result.stdout, /ℹ fail 0/)
    assert.match(readFileSync(testFile, 'utf8'), /from '@factoria-js\/testing'/)
  })

  it('rejects names that are not npm package names, so nothing is written outside --dir', async () => {
    for (const bad of ['x/..', '../escape', "@acme/a'b", '@acme/', 'Upper', '@/x', 'a/b/c', '.hidden']) {
      const stdout = createCapture()
      const stderr = createCapture()
      const kernel = createKernel({ cwd: tmpDir, stdout, stderr })
      assert.equal(await kernel.run(['make:plugin', bad, '--json']), 1, bad)
      assert.match(JSON.parse(stdout.output).error.message, /Invalid plugin name/, bad)
    }
    assert.equal(existsSync(resolve(tmpDir, 'plugins', '..', 'package.json')), false)
    assert.equal(existsSync(resolve(tmpDir, 'package.json')), false)
  })

  it('refuses to overwrite existing files with FCT_E061', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: tmpDir, stdout, stderr })

    const targetDir = resolve(tmpDir, 'plugins', 'audit')
    const code = await kernel.run([
      'make:plugin',
      '@acme/audit',
      '--dir',
      targetDir,
      '--json',
    ])

    assert.equal(code, 1)
    assert.match(stderr.output, /FCT_E061/)
    const json = JSON.parse(stdout.output)
    assert.equal(json.error.code, 'FCT_E061')
    assert.match(json.error.message, /already exists/i)
  })
})
