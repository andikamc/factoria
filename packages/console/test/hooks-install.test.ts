import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { createKernel } from '../src/kernel.ts'
import { capture, makeProject, removeProjects } from './helpers.ts'

const dirs: string[] = []
after(() => removeProjects(dirs))

async function fct(cwd: string, ...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = capture()
  const stderr = capture()
  const code = await createKernel({ cwd, stdout, stderr, env: {} }).run(argv)
  return { code, stdout: stdout.output, stderr: stderr.output }
}

describe('fct hooks:install', () => {
  it('writes an executable POSIX sh pre-commit hook and skips outer git config when not a git repo root', async () => {
    const dir = makeProject('hooks-plain', {
      'factoria.config.ts': `export default { name: 'hooks-app' }\n`,
      'package.json': JSON.stringify({
        name: 'hooks-app',
        private: true,
        packageManager: 'pnpm@12.16.1',
        scripts: { typecheck: 'tsc -p tsconfig.json', test: 'node --test' },
      }),
    })
    dirs.push(dir)

    const result = await fct(dir, 'hooks:install', '--json')
    assert.equal(result.code, 0, result.stderr)
    const hookPath = resolve(dir, '.githooks/pre-commit')
    assert.ok(existsSync(hookPath))
    const script = readFileSync(hookPath, 'utf8')
    assert.match(script, /^#!\/bin\/sh\n/)
    assert.match(script, /git diff --cached --name-only --diff-filter=ACMR/)
    assert.match(script, /pnpm run typecheck/)
    assert.match(script, /pnpm run lint/)
    assert.match(script, /pnpm run test/)

    // Valid POSIX sh syntax.
    const syntax = spawnSync('sh', ['-n', hookPath], { encoding: 'utf8' })
    assert.equal(syntax.status, 0, syntax.stderr)

    if (process.platform !== 'win32') {
      const mode = statSync(hookPath).mode
      assert.notEqual(mode & 0o111, 0, 'pre-commit hook must be executable')
    }

    const json = JSON.parse(result.stdout) as { hook: string; packageManager: string; hooksPathConfigured: boolean }
    assert.equal(json.hook, '.githooks/pre-commit')
    assert.equal(json.packageManager, 'pnpm')
    // Temp dir inside the monorepo must never rewrite the outer monorepo's core.hooksPath.
    assert.equal(json.hooksPathConfigured, false)
  })

  it('refuses to overwrite an existing hook without --force (FCT_E099) and overwrites with --force', async () => {
    const dir = makeProject('hooks-overwrite', {
      'factoria.config.ts': `export default { name: 'hooks-app' }\n`,
      'package.json': JSON.stringify({ name: 'hooks-app', private: true, packageManager: 'npm@10.0.0' }),
      '.githooks/pre-commit': '#!/bin/sh\necho custom\n',
    })
    dirs.push(dir)

    const refused = await fct(dir, 'hooks:install', '--json')
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /FCT_E099/)
    assert.equal(JSON.parse(refused.stdout).error.code, 'FCT_E099')
    assert.equal(readFileSync(resolve(dir, '.githooks/pre-commit'), 'utf8'), '#!/bin/sh\necho custom\n')

    const forced = await fct(dir, 'hooks:install', '--force')
    assert.equal(forced.code, 0, forced.stderr)
    const updated = readFileSync(resolve(dir, '.githooks/pre-commit'), 'utf8')
    assert.match(updated, /npm run typecheck/)
    assert.match(updated, /npm run test/)
  })

  it('configures git core.hooksPath .githooks inside a git repo and executes scripts on staged changes', async () => {
    const dir = makeProject('hooks-git', {
      'factoria.config.ts': `export default { name: 'hooks-git-app' }\n`,
      'package.json': JSON.stringify({
        name: 'hooks-git-app',
        private: true,
        packageManager: 'npm@10.0.0',
        scripts: {
          typecheck: 'node -e "require(\'node:fs\').appendFileSync(\'ran.log\', \'typecheck\\n\')"',
          lint: 'node -e "require(\'node:fs\').appendFileSync(\'ran.log\', \'lint\\n\')"',
          test: 'node -e "require(\'node:fs\').appendFileSync(\'ran.log\', \'test\\n\')"',
        },
      }),
    })
    dirs.push(dir)

    const init = spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)

    const installed = await fct(dir, 'hooks:install', '--json')
    assert.equal(installed.code, 0, installed.stderr)
    assert.equal(JSON.parse(installed.stdout).hooksPathConfigured, true)

    const cfg = spawnSync('git', ['config', '--get', 'core.hooksPath'], { cwd: dir, encoding: 'utf8' })
    assert.equal(cfg.status, 0)
    assert.equal(cfg.stdout.trim(), '.githooks')

    // With nothing staged, the hook exits 0 without running checks.
    const hookPath = resolve(dir, '.githooks/pre-commit')
    const emptyRun = spawnSync(hookPath, [], { cwd: dir, encoding: 'utf8' })
    assert.equal(emptyRun.status, 0, emptyRun.stderr)
    assert.equal(existsSync(resolve(dir, 'ran.log')), false)

    // Stage a file and commit via git; git invokes .githooks/pre-commit automatically.
    writeFileSync(resolve(dir, 'index.ts'), 'export const x = 1\n', 'utf8')
    assert.equal(spawnSync('git', ['add', 'index.ts'], { cwd: dir, encoding: 'utf8' }).status, 0)
    const commitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    const committed = spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, env: commitEnv, encoding: 'utf8' })
    assert.equal(committed.status, 0, committed.stderr)
    assert.equal(readFileSync(resolve(dir, 'ran.log'), 'utf8'), 'typecheck\nlint\ntest\n')

    // A failing script blocks the commit.
    writeFileSync(
      resolve(dir, 'package.json'),
      JSON.stringify({
        name: 'hooks-git-app',
        private: true,
        packageManager: 'npm@10.0.0',
        scripts: {
          typecheck: 'node -e "process.exit(1)"',
          test: 'node -e "require(\'node:fs\').appendFileSync(\'ran.log\', \'should-not-run\\n\')"',
        },
      }),
      'utf8',
    )
    assert.equal(spawnSync('git', ['add', 'package.json'], { cwd: dir, encoding: 'utf8' }).status, 0)
    const blocked = spawnSync('git', ['commit', '-m', 'fail'], { cwd: dir, env: commitEnv, encoding: 'utf8' })
    assert.notEqual(blocked.status, 0)
    assert.doesNotMatch(readFileSync(resolve(dir, 'ran.log'), 'utf8'), /should-not-run/)
  })
})
