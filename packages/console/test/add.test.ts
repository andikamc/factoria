import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { after, afterEach, describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { createKernel } from '../src/kernel.ts'
import { addImport, addPlugin } from '../src/recipes/codemod.ts'
import { defineRecipe } from '../src/recipes/define.ts'
import { detectPackageManager, installCommand, renderDiff, workspaceProviding } from '../src/recipes/plan.ts'
import { setProcessRunner } from '../src/recipes/process.ts'
import type { ProcessRunner } from '../src/recipes/process.ts'

const tmpBase = resolve('packages/console/test/.tmp')

function capture() {
  let buf = ''
  return { write: (chunk: string) => void (buf += chunk), get output() { return buf } }
}

const EMPTY_CONFIG = `import { defineConfig } from '@factoria-js/core'

export default defineConfig({
  name: 'add-app',
})
`

/** Snapshot of every file in `dir` (relative path → content), to prove nothing changed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(resolve(current, entry.name), rel)
      else out[rel] = readFileSync(resolve(current, entry.name), 'utf8')
    }
  }
  walk(dir, '')
  return out
}

describe('fct add', () => {
  const dirs: string[] = []
  let restore: ProcessRunner | undefined
  const installs: { command: string; args: readonly string[]; cwd: string }[] = []

  function project(files: Readonly<Record<string, string>> = {}): string {
    mkdirSync(tmpBase, { recursive: true })
    const dir = mkdtempSync(resolve(tmpBase, 'add-'))
    dirs.push(dir)
    writeFileSync(resolve(dir, 'factoria.config.ts'), EMPTY_CONFIG)
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'add-app', type: 'module', packageManager: 'pnpm@12.16.1', dependencies: { '@factoria-js/core': 'workspace:*' } }, null, 2))
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(resolve(dir, name, '..'), { recursive: true })
      writeFileSync(resolve(dir, name), content)
    }
    return dir
  }

  /** A package manager that records the call and exits with `code` (no network, no install). */
  function fakeInstall(code: number): void {
    restore = setProcessRunner(async (command, args, cwd) => {
      installs.push({ command, args, cwd })
      return code
    })
  }

  afterEach(() => {
    if (restore !== undefined) setProcessRunner(restore)
    restore = undefined
    installs.length = 0
  })

  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    if (existsSync(tmpBase) && readdirSync(tmpBase).length === 0) rmSync(tmpBase, { recursive: true, force: true })
  })

  it('acceptance: `fct add http` on an empty app produces a working HTTP app', async () => {
    const dir = project()
    fakeInstall(0)
    const stdout = capture()
    const stderr = capture()
    const code = await createKernel({ cwd: dir, stdout, stderr, confirm: async () => true }).run(['add', 'http'])
    assert.equal(code, 0, stderr.output)

    // Install ran with the project's package manager, before any file was written.
    assert.deepEqual(installs, [{ command: 'pnpm', args: ['add', '--workspace', '@factoria-js/http'], cwd: dir }])

    const config = readFileSync(resolve(dir, 'factoria.config.ts'), 'utf8')
    assert.match(config, /import \{ http \} from '@factoria-js\/http'/)
    assert.match(config, /plugins: \[http\(\)\]/)
    assert.ok(existsSync(resolve(dir, 'bin/server.ts')))
    assert.match(readFileSync(resolve(dir, '.env.example'), 'utf8'), /^# HTTP port.*\nPORT=3333\n$/)
    assert.match(stdout.output, /\+ import \{ http \} from '@factoria-js\/http'/, 'the diff is shown')
    assert.match(stdout.output, /fct serve --watch/, 'next steps are printed')

    // "Working app": the generated server boots from the edited config and answers HTTP.
    const routesConfig = config.replace('plugins: [http()]', "plugins: [http({ port: 0, host: '127.0.0.1', routes: [defineRoutes((router) => router.get('/ping', () => 'pong'))] })]")
    writeFileSync(resolve(dir, 'factoria.config.ts'), routesConfig.replace("import { http } from '@factoria-js/http'", "import { defineRoutes, http } from '@factoria-js/http'"))
    const child = spawn(process.execPath, ['--no-warnings', resolve(dir, 'bin/server.ts')], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
    let exited = false
    const exit = new Promise<void>((resolveExit) => child.once('exit', () => {
      exited = true
      resolveExit()
    }))
    try {
      const port = await new Promise<number>((resolvePort, reject) => {
        let out = ''
        let errors = ''
        const guard = setTimeout(() => reject(new Error(`server did not start within 10 s. stdout: ${out} stderr: ${errors}`)), 10_000)
        child.stderr.on('data', (chunk: Buffer) => void (errors += chunk.toString()))
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString()
          // Only complete lines: a chunk can end mid-line, and a throw here would escape the promise.
          for (const line of out.split('\n').slice(0, -1)) {
            if (!line.includes('HTTP server listening')) continue
            try {
              const parsed = JSON.parse(line) as { port: number }
              clearTimeout(guard)
              resolvePort(parsed.port)
            } catch (error) {
              clearTimeout(guard)
              reject(error)
            }
          }
        })
        void exit.then(() => {
          clearTimeout(guard)
          reject(new Error(`server exited early. stderr: ${errors}`))
        })
      })
      const response = await fetch(`http://127.0.0.1:${port}/ping`, { signal: AbortSignal.timeout(5000) })
      assert.equal(response.status, 200)
      assert.equal(await response.text(), 'pong')
    } finally {
      if (!exited) child.kill('SIGTERM')
      // Never wait forever on the child: fall back to SIGKILL.
      const killer = setTimeout(() => child.kill('SIGKILL'), 5000)
      await exit
      clearTimeout(killer)
    }
  })

  it('acceptance: declining the diff leaves every file unchanged and installs nothing', async () => {
    const dir = project({ '.env.example': 'APP_KEY=\n' })
    fakeInstall(0)
    const before = snapshot(dir)
    const questions: string[] = []
    const stdout = capture()
    const code = await createKernel({
      cwd: dir,
      stdout,
      stderr: capture(),
      confirm: async (question) => {
        questions.push(question)
        return false
      },
    }).run(['add', 'http'])
    assert.equal(code, 1)
    assert.deepEqual(questions, ['Apply these changes?'])
    assert.deepEqual(snapshot(dir), before)
    assert.deepEqual(installs, [])
    assert.match(stdout.output, /No changes were made/)
  })

  it('without a TTY and without --yes, the default prompt answers no', async () => {
    const dir = project()
    fakeInstall(0)
    const before = snapshot(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['add', 'http']), 1)
    assert.deepEqual(snapshot(dir), before)
  })

  it('--dry-run prints the plan as JSON and changes nothing', async () => {
    const dir = project()
    fakeInstall(0)
    const before = snapshot(dir)
    const stdout = capture()
    assert.equal(await createKernel({ cwd: dir, stdout, stderr: capture() }).run(['add', '@factoria-js/http', '--dry-run', '--json']), 0)
    const plan = JSON.parse(stdout.output) as { package: string; install: string; applied: boolean; changes: { path: string; action: string }[] }
    assert.equal(plan.package, '@factoria-js/http')
    assert.equal(plan.install, 'pnpm add --workspace @factoria-js/http')
    assert.equal(plan.applied, false)
    assert.deepEqual(plan.changes.map((change) => `${change.action} ${change.path}`), ['update factoria.config.ts', 'create bin/server.ts', 'create .env.example'])
    assert.deepEqual(snapshot(dir), before)
    assert.deepEqual(installs, [])
  })

  it('is idempotent: a second run reports nothing to do', async () => {
    const dir = project()
    fakeInstall(0)
    await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['add', 'http', '--yes'])
    const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    pkg.dependencies['@factoria-js/http'] = 'workspace:*'
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify(pkg))
    const before = snapshot(dir)
    const stdout = capture()
    assert.equal(await createKernel({ cwd: dir, stdout, stderr: capture() }).run(['add', 'http', '--yes']), 0)
    assert.match(stdout.output, /already installed and configured/)
    assert.deepEqual(snapshot(dir), before)
  })

  it('a failed install changes no file (FCT_E065)', async () => {
    const dir = project()
    fakeInstall(7)
    const before = snapshot(dir)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['add', 'http', '--yes']), 1)
    assert.match(stderr.output, /FCT_E065: `pnpm add --workspace @factoria-js\/http` exited with code 7/)
    assert.deepEqual(snapshot(dir), before)
  })

  it('never overwrites an existing file the recipe would create (FCT_E064)', async () => {
    const dir = project({ 'bin/server.ts': '// my own server\n' })
    fakeInstall(0)
    const before = snapshot(dir)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['add', 'http', '--yes']), 1)
    assert.match(stderr.output, /FCT_E064: \[@factoria-js\/http\] "bin\/server\.ts" already exists/)
    assert.deepEqual(snapshot(dir), before)
  })

  it('refuses a config it cannot edit safely, naming the manual change (FCT_E064)', async () => {
    const dir = project()
    writeFileSync(resolve(dir, 'factoria.config.ts'), "import { defineConfig } from '@factoria-js/core'\nexport default defineConfig({ plugins: makePlugins() })\n")
    fakeInstall(0)
    const before = snapshot(dir)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['add', 'http', '--yes']), 1)
    assert.match(stderr.output, /FCT_E064: .*Apply this change by hand: add http\(\) to plugins/)
    assert.deepEqual(snapshot(dir), before)
  })

  it('--skip-install writes the files without running the package manager', async () => {
    const dir = project()
    fakeInstall(0)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['add', 'http', '--yes', '--skip-install']), 0)
    assert.deepEqual(installs, [])
    assert.match(readFileSync(resolve(dir, 'factoria.config.ts'), 'utf8'), /plugins: \[http\(\)\]/)
  })

  it('installs dev-only recipes as devDependencies (testing)', async () => {
    const dir = project()
    fakeInstall(0)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['add', 'testing', '--yes']), 0)
    assert.deepEqual(installs[0]?.args, ['add', '-D', '--workspace', '@factoria-js/testing'])
  })

  it('loads a third-party recipe from the installed package\'s ./recipe export', async () => {
    // Published packages ship .js: Node refuses to strip types under node_modules.
    const dir = project({
      'node_modules/@acme/audit/package.json': JSON.stringify({ name: '@acme/audit', type: 'module', exports: { '.': './index.js', './recipe': './recipe.js' } }),
      'node_modules/@acme/audit/index.js': 'export const audit = () => ({})\n',
      'node_modules/@acme/audit/recipe.js': `export default { kind: 'recipe', package: '@acme/audit', imports: [{ names: ['audit'], from: '@acme/audit' }], plugins: ['audit()'] }\n`,
    })
    const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    pkg.dependencies['@acme/audit'] = '1.0.0'
    writeFileSync(resolve(dir, 'package.json'), JSON.stringify(pkg))
    fakeInstall(0)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['add', '@acme/audit', '--yes']), 0)
    assert.deepEqual(installs, [], 'already declared, so nothing is installed')
    assert.match(readFileSync(resolve(dir, 'factoria.config.ts'), 'utf8'), /plugins: \[audit\(\)\]/)
  })

  it('a published recipe shipped as .ts is reported clearly (FCT_E063)', async () => {
    const dir = project({
      'node_modules/@acme/tsonly/package.json': JSON.stringify({ name: '@acme/tsonly', type: 'module', exports: { './recipe': './recipe.ts' } }),
      'node_modules/@acme/tsonly/recipe.ts': "export default { kind: 'recipe', package: '@acme/tsonly' }\n",
    })
    fakeInstall(0)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['add', '@acme/tsonly', '--yes']), 1)
    assert.match(stderr.output, /FCT_E063: "@acme\/tsonly\/recipe" could not be loaded\. .*must ship \.js/)
  })

  it('an unknown package has no recipe (FCT_E063)', async () => {
    const dir = project()
    fakeInstall(0)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['add', '@acme/missing', '--yes']), 1)
    assert.match(stderr.output, /FCT_E063: No recipe for "@acme\/missing"/)
  })
})

describe('recipe helpers', () => {
  it('defineRecipe rejects unsafe paths, bad names and bad env keys', () => {
    for (const bad of [
      { package: 'x', files: [{ path: '../evil.ts', content: '' }] },
      { package: 'x', files: [{ path: '/etc/passwd', content: '' }] },
      { package: 'x', files: [{ path: 'C:\\evil.ts', content: '' }] },
      { package: 'x', imports: [{ names: ['a b'], from: 'x' }] },
      { package: 'x', imports: [{ names: ['a'], from: "x'; evil" }] },
      { package: 'x', plugins: ['a()\nevil()'] },
      { package: 'x', env: [{ key: 'lower', example: '' }] },
      { package: 'x', env: [{ key: 'OK', example: 'a\nB=c' }] },
    ]) {
      assert.throws(() => defineRecipe(bad), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E064', JSON.stringify(bad))
    }
    assert.equal(defineRecipe({ package: 'ok', files: [{ path: 'config/x.ts', content: '' }] }).kind, 'recipe')
  })

  it('detects the package manager from packageManager, then lockfiles, then the user agent', () => {
    // Outside the repo, so the walk-up does not reach this monorepo's own pnpm-lock.yaml.
    const dir = mkdtempSync(resolve(tmpdir(), 'fct-pm-'))
    try {
      assert.equal(detectPackageManager(dir, { npm_config_user_agent: 'yarn/4.0.0 node/v26' }), 'yarn')
      writeFileSync(resolve(dir, 'package-lock.json'), '{}')
      assert.equal(detectPackageManager(dir, {}), 'npm')
      writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ packageManager: 'bun@1.2.0' }))
      assert.equal(detectPackageManager(dir, {}), 'bun')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    assert.deepEqual(installCommand('npm', ['a'], true), { command: 'npm', args: ['install', '--save-dev', 'a'] })
    assert.deepEqual(installCommand('yarn', ['a', 'b'], false), { command: 'yarn', args: ['add', 'a', 'b'] })
    assert.deepEqual(installCommand('pnpm', ['a'], false, true), { command: 'pnpm', args: ['add', '--workspace', 'a'] })
    assert.deepEqual(installCommand('npm', ['a'], false, true), { command: 'npm', args: ['install', 'a'] }, '--workspace is pnpm-only')
  })

  it('links from the pnpm workspace only when it holds every package', () => {
    const ws = mkdtempSync(resolve(tmpdir(), 'fct-ws-'))
    try {
      writeFileSync(resolve(ws, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
      mkdirSync(resolve(ws, 'packages/http'), { recursive: true })
      writeFileSync(resolve(ws, 'packages/http/package.json'), JSON.stringify({ name: '@factoria-js/http' }))
      mkdirSync(resolve(ws, 'apps/api'), { recursive: true })
      assert.equal(workspaceProviding(resolve(ws, 'apps/api'), ['@factoria-js/http']), ws)
      assert.equal(workspaceProviding(resolve(ws, 'apps/api'), ['@factoria-js/http', '@acme/other']), undefined)
      assert.equal(workspaceProviding(tmpdir(), ['@factoria-js/http']), undefined)
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })

  it('renderDiff shows only changed lines with context, removals first', () => {
    const original = "import { defineConfig } from '@factoria-js/core'\n\nexport default defineConfig({\n  name: 'a',\n})\n"
    const edited = "import { defineConfig } from '@factoria-js/core'\nimport { http } from '@factoria-js/http'\n\nexport default defineConfig({\n  name: 'a',\n  plugins: [http()],\n})\n"
    assert.equal(
      renderDiff({ path: 'factoria.config.ts', action: 'update', before: original, after: edited }),
      [
        '--- factoria.config.ts',
        '+++ factoria.config.ts',
        "  import { defineConfig } from '@factoria-js/core'",
        "+ import { http } from '@factoria-js/http'",
        '  ',
        '  export default defineConfig({',
        "    name: 'a',",
        '+   plugins: [http()],',
        '  })',
      ].join('\n'),
    )
    const long = `${Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n')}\n`
    const replaced = renderDiff({ path: 'x', action: 'update', before: long, after: long.replace('line 10', 'line ten') })
    assert.deepEqual(replaced.split('\n'), ['--- x', '+++ x', '  …', '  line 8', '  line 9', '- line 10', '+ line ten', '  line 11', '  line 12', '  …'])
    assert.equal(renderDiff({ path: 'n', action: 'create', before: undefined, after: 'A=1\n' }), '+++ n (new file)\n+ A=1')
  })

  it('codemods keep multi-line plugin arrays and skip lookalikes in strings and comments', () => {
    const source = "import { defineConfig } from '@factoria-js/core'\n// plugins: [fake]\nconst note = 'plugins: [nope]'\nexport default defineConfig({\n  plugins: [\n    audit(),\n  ],\n})\n"
    const out = addPlugin(addImport(source, { names: ['http'], from: '@factoria-js/http' }), 'http()')
    assert.match(out, /plugins: \[\n {4}audit\(\),\n {4}http\(\),\n {2}\]/)
    assert.match(out, /\/\/ plugins: \[fake\]/)
    assert.match(out, /'plugins: \[nope\]'/)
    assert.equal(addPlugin(out, 'http()'), out, 'idempotent')
  })
})
