import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { deprecate, deprecated } from '../src/index.ts'
import { resetDeprecationsForTesting } from '../src/deprecation.ts'

const run = promisify(execFile)

function named(): number {
  return 1
}
const INDEX = resolve(import.meta.dirname, '../src/index.ts')

describe('deprecations', () => {
  afterEach(() => resetDeprecationsForTesting())

  it('acceptance: a deprecated API emits its warning once per process', async () => {
    // A real process, so the warning goes through Node's own deprecation channel.
    const script = `
      import { deprecated } from ${JSON.stringify(INDEX)}
      const oldApi = deprecated({ code: 'FCT_DEP001', message: 'oldApi() is deprecated; use newApi().', removedIn: '2.0.0' }, (x) => x * 2)
      let sum = 0
      for (let i = 0; i < 5; i++) sum += oldApi(i)
      console.log(sum, oldApi.name)
    `
    const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', script])
    // The arrow function passed in has no name, so the wrapper keeps the empty name.
    assert.equal(stdout.trim(), '20')
    const lines = stderr.split('\n').filter((line) => line.includes('FCT_DEP001'))
    assert.equal(lines.length, 1, `expected one warning, got:\n${stderr}`)
    assert.match(lines[0]!, /\[FCT_DEP001\] DeprecationWarning: oldApi\(\) is deprecated; use newApi\(\)\. It will be removed in 2\.0\.0\./)
  })

  it('--no-deprecation silences it, like Node deprecations', async () => {
    const script = `import { deprecate } from ${JSON.stringify(INDEX)}; deprecate({ code: 'FCT_DEP002', message: 'x.', removedIn: '2.0.0' })`
    const { stderr } = await run(process.execPath, ['--no-deprecation', '--input-type=module', '-e', script])
    assert.doesNotMatch(stderr, /FCT_DEP002/)
  })

  it('deprecate() reports whether it warned, and keeps the wrapped function name', () => {
    const warnings: unknown[] = []
    const listener = (warning: Error): void => {
      warnings.push((warning as Error & { code?: string }).code)
    }
    process.on('warning', listener)
    try {
      assert.equal(deprecate({ code: 'FCT_DEP003', message: 'a.', removedIn: '2.0.0' }), true)
      assert.equal(deprecate({ code: 'FCT_DEP003', message: 'a.', removedIn: '2.0.0' }), false)
      assert.equal(deprecated({ code: 'FCT_DEP004', message: 'b.', removedIn: '2.0.0' }, named).name, 'named')
    } finally {
      process.off('warning', listener)
    }
  })
})
