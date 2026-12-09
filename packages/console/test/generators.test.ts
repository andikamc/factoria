import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createKernel } from '../src/kernel.ts'
import { capture, cleanEnv, makeProject, removeProjects, repoRoot } from './helpers.ts'

const execFileAsync = promisify(execFile)
const dirs: string[] = []
after(() => removeProjects(dirs))

const tsc = resolve(repoRoot, 'node_modules/typescript/bin/tsc')

async function fct(dir: string, ...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = capture()
  const stderr = capture()
  const code = await createKernel({ cwd: dir, stdout, stderr }).run(argv)
  return { code, stdout: stdout.output, stderr: stderr.output }
}

describe('generators', () => {
  const GENERATED = {
    'app/controllers/blog-post.ts': 'tests/blog-post-controller.test.ts',
    'app/middleware/request-id.ts': 'tests/request-id-middleware.test.ts',
    'app/commands/report-daily.ts': 'tests/report-daily-command.test.ts',
    'app/providers/mail.ts': 'tests/mail-provider.test.ts',
  } as const

  it('generates controller, middleware, command, provider and test; the result type-checks and its tests pass', async () => {
    const dir = makeProject('generators', {
      'factoria.config.ts': `export default { name: 'generators-app' }\n`,
      'tsconfig.json': JSON.stringify({ extends: '../../../../../tsconfig.base.json', compilerOptions: { noEmit: true }, include: ['**/*.ts'] }),
    })
    dirs.push(dir)

    for (const argv of [
      ['make:controller', 'BlogPost'],
      ['make:middleware', 'request-id'],
      ['make:command', 'report:daily'],
      ['make:provider', 'Mail'],
      ['make:test', 'checkout'],
    ]) {
      const result = await fct(dir, ...argv)
      assert.equal(result.code, 0, `${argv.join(' ')}: ${result.stderr}`)
    }
    for (const [source, test] of Object.entries(GENERATED)) {
      assert.ok(existsSync(resolve(dir, source)), source)
      assert.ok(existsSync(resolve(dir, test)), test)
    }
    assert.ok(existsSync(resolve(dir, 'tests/checkout.test.ts')))
    assert.match(readFileSync(resolve(dir, 'app/controllers/blog-post.ts'), 'utf8'), /defineController\("blog-posts"/)

    // Type-check with the repo tsc (node + script path, not .bin/tsc, which is POSIX-only).
    try {
      await execFileAsync(process.execPath, [tsc, '-p', resolve(dir, 'tsconfig.json')], { cwd: dir, timeout: 120_000 })
    } catch (error) {
      assert.fail(`generated files do not type-check:\n${(error as { stdout?: string }).stdout ?? String(error)}`)
    }

    const tests = [...Object.values(GENERATED), 'tests/checkout.test.ts'].map((test) => resolve(dir, test))
    const result = await execFileAsync(process.execPath, ['--no-warnings', '--test', ...tests], { cwd: dir, env: cleanEnv(), timeout: 120_000 })
    assert.match(result.stdout, /ℹ pass 5/)
    assert.match(result.stdout, /ℹ fail 0/)
  })

  it('never overwrites: a second run fails with FCT_E099 and leaves the file as edited', async () => {
    const dir = makeProject('generators-overwrite', { 'factoria.config.ts': `export default { name: 'x' }\n` })
    dirs.push(dir)
    assert.equal((await fct(dir, 'make:controller', 'Post')).code, 0)
    const file = resolve(dir, 'app/controllers/post.ts')
    const before = readFileSync(file, 'utf8')
    const again = await fct(dir, 'make:controller', 'Post', '--json')
    assert.equal(again.code, 1)
    assert.match(again.stderr, /FCT_E099/)
    assert.equal(JSON.parse(again.stdout).error.code, 'FCT_E099')
    assert.equal(readFileSync(file, 'utf8'), before)

    // One existing file blocks the whole run: the test file must not be written either.
    const dir2 = makeProject('generators-partial', { 'factoria.config.ts': `export default { name: 'x' }\n`, 'tests/audit-middleware.test.ts': '// mine\n' })
    dirs.push(dir2)
    const partial = await fct(dir2, 'make:middleware', 'audit')
    assert.equal(partial.code, 1)
    assert.match(partial.stderr, /FCT_E099/)
    assert.equal(existsSync(resolve(dir2, 'app/middleware/audit.ts')), false)
    assert.equal(readFileSync(resolve(dir2, 'tests/audit-middleware.test.ts'), 'utf8'), '// mine\n')
  })

  it('rejects names that are not safe identifiers, writing nothing', async () => {
    const dir = makeProject('generators-names', { 'factoria.config.ts': `export default { name: 'x' }\n` })
    dirs.push(dir)
    for (const argv of [
      ['make:controller', '../Escape'],
      ['make:controller', 'Bad Name'],
      ['make:controller', "A'b"],
      ['make:middleware', 'Upper'],
      ['make:middleware', '../x'],
      ['make:command', 'Report:daily'],
      ['make:command', 'a:..'],
      ['make:provider', '1Mail'],
      ['make:test', 'x/y'],
    ]) {
      const result = await fct(dir, ...argv)
      assert.equal(result.code, 1, argv.join(' '))
      assert.match(result.stderr, /FCT_E061/, argv.join(' '))
    }
    assert.equal(existsSync(resolve(dir, 'app')), false)
    assert.equal(existsSync(resolve(dir, 'tests')), false)
  })

  it('fct explain covers the build and overwrite codes', async () => {
    for (const code of ['FCT_E098', 'FCT_E099']) {
      const result = await fct(repoRoot, 'explain', code)
      assert.equal(result.code, 0, result.stderr)
    }
  })
})
