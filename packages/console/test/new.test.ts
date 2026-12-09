import { DOCKER_PNPM_VERSION } from '../src/docker.ts'
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createKernel } from '../src/kernel.ts'
import { capture, cleanEnv, freePort, makeProject, removeProjects, repoRoot, runNode, stop, waitForOk } from './helpers.ts'

const execFileAsync = promisify(execFile)
const dirs: string[] = []
after(() => removeProjects(dirs))

async function fct(cwd: string, ...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = capture()
  const stderr = capture()
  const code = await createKernel({ cwd, stdout, stderr }).run(argv)
  return { code, stdout: stdout.output, stderr: stderr.output }
}

describe('fct new --kit=api', () => {
  it('creates a project whose generated test passes, that type-checks, and whose server answers /ping and /health', async () => {
    // The parent is a temp folder inside the repo, so the project's `@factoria-js/*` imports resolve through
    // the workspace links in the repo's node_modules: no install, no edits to the generated files.
    const parent = makeProject('new')
    dirs.push(parent)
    const result = await fct(parent, 'new', 'demo-api', '--kit=api', '--json')
    assert.equal(result.code, 0, result.stderr)
    const dir = resolve(parent, 'demo-api')

    for (const file of [
      'package.json', '.npmrc', 'factoria.config.ts', 'bin/server.ts', 'app/routes.ts', 'tests/ping.test.ts',
      '.github/workflows/ci.yml', '.github/workflows/release.yml', 'Dockerfile', '.gitignore', '.env.example', '.dockerignore', 'pnpm-workspace.yaml',
      'AGENTS.md', 'CLAUDE.md', 'GEMINI.md',
    ]) {
      assert.ok(existsSync(resolve(dir, file)), file)
    }
    const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as {
      type: string
      scripts: Record<string, string>
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
      packageManager?: string
    }
    assert.equal(pkg.type, 'module')
    // The generated CI's pnpm/action-setup has no `version`: it reads packageManager, and stops with
    // "No pnpm version is specified" when it is missing. It must equal the pnpm the Dockerfile installs.
    assert.equal(pkg.packageManager, `pnpm@${DOCKER_PNPM_VERSION}`)
    for (const name of ['core', 'http', 'database', 'orm', 'health', 'validator']) assert.ok(`@factoria-js/${name}` in pkg.dependencies, name)
    for (const name of ['@factoria-js/testing', '@factoria-js/console', 'typescript']) assert.ok(name in pkg.devDependencies, name)
    assert.deepEqual(
      ['dev', 'test', 'build', 'start'].map((script) => pkg.scripts[script]),
      ['fct serve --watch', 'node --no-warnings --test "tests/**/*.test.ts"', 'fct build', 'fct start'],
    )
    // pnpm 12 ignores ${VAR} and credentials in a project .npmrc: the registry is literal and no token is there.
    const npmrc = readFileSync(resolve(dir, '.npmrc'), 'utf8')
    assert.match(npmrc, /^@factoria-js:registry=https:\/\/npm\.pkg\.github\.com\/$/m)
    assert.doesNotMatch(npmrc.replace(/^#.*$/gm, ''), /\$\{|_authToken|_auth=/, 'no variable and no credential in the project .npmrc')
    const ci = readFileSync(resolve(dir, '.github/workflows/ci.yml'), 'utf8')
    // GitHub Packages always asks for a token, even for a public package, so CI and the Docker build both require one.
    assert.match(ci, /FACTORIA_NPM_TOKEN: \$\{\{ secrets\.FACTORIA_NPM_TOKEN \}\}/)
    assert.doesNotMatch(ci, /^ {2}pnpm_config__auth:/m, 'no unconditional auth in the workflow env')
    assert.match(ci, /if \[ -z "\$FACTORIA_NPM_TOKEN" \]; then\n\s+echo "FACTORIA_NPM_TOKEN is required/)
    assert.match(ci, /export pnpm_config__auth=/)
    assert.match(ci, /^\s+- run: pnpm typecheck$/m)
    assert.match(ci, /^\s+- run: pnpm fct check$/m)
    assert.match(ci, /^\s+- run: pnpm fct env:example --check$/m)
    const docker = readFileSync(resolve(dir, 'Dockerfile'), 'utf8')
    assert.ok(docker.includes(`RUN npm install --global pnpm@${DOCKER_PNPM_VERSION}`), 'the image installs the same pnpm as packageManager')
    // Every starter registers health(): the image checks /health/live on the app's PORT, before CMD.
    assert.match(docker, /^HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \\\n {2}CMD node -e ".*\/health\/live'.*"$/m)
    assert.ok(docker.indexOf('HEALTHCHECK') < docker.indexOf('CMD ["node"'), 'HEALTHCHECK comes before the start command')
    assert.match(docker, /--mount=type=secret,id=FACTORIA_NPM_TOKEN,env=FACTORIA_NPM_TOKEN \\\n/)
    assert.match(docker, /if \[ -z "\$\{FACTORIA_NPM_TOKEN:-\}" \]; then/)
    assert.match(docker, /a GitHub token with read:packages/, 'the build fails with a message that says how to pass the token')
    // A fresh @factoria-js release is younger than pnpm's one-day minimumReleaseAge; without this exclusion pnpm
    // pins the oldest matching version instead (a 1.0.0 whose fct bin was broken was installed that way).
    const workspace = readFileSync(resolve(dir, 'pnpm-workspace.yaml'), 'utf8')
    assert.match(workspace, /^minimumReleaseAge: 1440$/m)
    assert.match(workspace, /^minimumReleaseAgeExclude:\n {2}- '@factoria-js\/\*'$/m)
    // The rest of the framework's own supply-chain policy (pnpm-workspace.yaml at the repository root).
    for (const setting of [/^trustPolicy: no-downgrade$/m, /^blockExoticSubdeps: true$/m, /^engineStrict: true$/m]) assert.match(workspace, setting)
    assert.match(docker, /^COPY package\.json pnpm-lock\.yaml\* pnpm-workspace\.yaml\* \.npmrc\* \.\/$/m, 'the image installs with the same pnpm settings')
    // Agents look the framework up in its docs, never in node_modules/@factoria-js, and Claude Code enforces it.
    const agents = readFileSync(resolve(dir, 'AGENTS.md'), 'utf8')
    for (const step of ['npx fct docs "<words>"', 'npx fct docs --api', 'npx fct explain FCT_E070', 'docs_search', 'Do not read, grep or list files under `node_modules/@factoria-js/`']) assert.ok(agents.includes(step), `AGENTS.md names ${step}`)
    assert.doesNotMatch(agents, /dist\/index\.d\.ts/, 'no step sends agents to the compiled code')
    assert.match(readFileSync(resolve(dir, 'CLAUDE.md'), 'utf8'), /^@AGENTS\.md$/m)
    const claude = JSON.parse(readFileSync(resolve(dir, '.claude/settings.json'), 'utf8')) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] }; permissions: { deny: string[] } }
    assert.match(claude.hooks.PreToolUse[0]!.matcher, /Read\|Grep\|Glob\|Bash/)
    assert.match(claude.hooks.PreToolUse[0]!.hooks[0]!.command, /\.agents\/factoria-docs-guard\.mjs" --agent claude$/)
    assert.ok(claude.permissions.deny.includes('Read(./node_modules/@factoria-js/**)'), 'the deny rule holds without the hook')
    assert.match(readFileSync(resolve(dir, '.agents/factoria-docs-guard.mjs'), 'utf8'), /permissionDecision: 'deny'/)
    // Every supported agent gets its hook config, all running the one shared guard.
    for (const file of ['.cursor/hooks.json', '.codex/hooks.json', '.gemini/settings.json']) assert.match(readFileSync(resolve(dir, file), 'utf8'), /\.agents\/factoria-docs-guard\.mjs --agent (cursor|codex|gemini)/, file)
    assert.deepEqual(JSON.parse(readFileSync(resolve(dir, '.mcp.json'), 'utf8')), { mcpServers: { factoria: { command: 'npx', args: ['fct', 'docs:mcp'] } } })
    assert.doesNotMatch(docker, /^(ARG|ENV) .*TOKEN/m, 'the token is never a build arg or env (those stay in the image)')
    const config = readFileSync(resolve(dir, 'factoria.config.ts'), 'utf8')
    assert.match(config, /sqlite\(\{ file: process\.env\.DB_DATABASE \?\? 'storage\/app\.db' \}\)/)
    assert.match(config, /\/\/ import \{ auth \} from '@factoria-js\/auth'/)
    assert.doesNotMatch(config.replace(/^\s*\/\/.*$/gm, ''), /@factoria-js\/auth/)
    assert.match(readFileSync(resolve(dir, 'Dockerfile'), 'utf8'), /^USER node$/m)
    // Without --queue there is no worker, no queue dependency and no queue entry in the config.
    assert.equal(existsSync(resolve(dir, 'bin/worker.ts')), false, 'no worker without --queue')
    assert.ok(!('@factoria-js/queue' in pkg.dependencies), 'no queue dependency without --queue')
    assert.ok(!('worker' in pkg.scripts), 'no worker script without --queue')
    assert.doesNotMatch(config, /queue\(/)
    // The release workflow: a tag only, the tag validated by the regex and passed through env, never ${{ }} in a run script.
    const release = readFileSync(resolve(dir, '.github/workflows/release.yml'), 'utf8')
    assert.match(release, /tags: \['v\*'\]/)
    assert.ok(release.includes(String.raw`^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$`), 'the tag regex')
    assert.match(release, /--password-stdin/)
    assert.match(release, /REGISTRY_TOKEN: \$\{\{ secrets\.REGISTRY_TOKEN \}\}/)
    assert.match(release, /IMAGE: \$\{\{ vars\.IMAGE \}\}/)
    // The image installs @factoria-js/* from GitHub Packages, so the docker build passes the token as a BuildKit
    // secret: it is in no layer, and it is written to a runner temp file that is removed straight after.
    assert.match(release, /--secret id=FACTORIA_NPM_TOKEN,src="\$RUNNER_TEMP\/factoria-npm-token"/)
    assert.match(release, /rm -f "\$RUNNER_TEMP\/factoria-npm-token"/)
    assert.match(release, /FACTORIA_NPM_TOKEN: \$\{\{ secrets\.FACTORIA_NPM_TOKEN \}\}/)
    assert.doesNotMatch(release, /\$\{\{ secrets\.FACTORIA_NPM_TOKEN \}\}.*--secret/, 'the token never appears inline in the build command')
    const runScripts = [...release.matchAll(/^ {8}run: \|?\n((?: {10}.*\n?)*)/gm)].map((match) => match[1]!).join('\n')
    assert.doesNotMatch(runScripts, /\$\{\{/, 'no expression inside a run script')
    assert.doesNotMatch(release, /uses: (?!actions\/checkout|pnpm\/action-setup|actions\/setup-node)/, 'no action beyond the ones ci.yml uses')

    // The structure is visible from the start: every default folder exists, kept by a .gitkeep note.
    for (const folder of ['app/controllers', 'app/models', 'app/jobs', 'config', 'database/migrations', 'database/seeders', 'resources/views', 'lang', 'public', 'storage']) {
      assert.ok(existsSync(resolve(dir, folder, '.gitkeep')), folder)
    }
    // .env.example has placeholders only, covers what the framework reads, and is the one env file git keeps.
    const example = readFileSync(resolve(dir, '.env.example'), 'utf8')
    for (const key of ['APP_ENV', 'APP_KEY', 'APP_PREVIOUS_KEYS', 'PORT', 'DB_CONNECTION', 'DB_DATABASE', 'DATABASE_URL', 'DB_HOST', 'DB_PORT', 'DB_USERNAME', 'DB_PASSWORD']) {
      assert.match(example, new RegExp(`^${key}=`, 'm'), key)
    }
    assert.match(example, /^APP_KEY=base64:REPLACE_WITH/m, 'APP_KEY is a placeholder, not a usable key')
    const ignore = readFileSync(resolve(dir, '.gitignore'), 'utf8')
    assert.match(ignore, /^\.env$/m)
    assert.match(ignore, /^!\.env\.example$/m)
    assert.match(ignore, /^storage\/\*$/m)

    // The generated test, untouched, passes.
    const test = await execFileAsync(process.execPath, ['--no-warnings', '--test', 'tests/ping.test.ts'], { cwd: dir, env: cleanEnv(), timeout: 120_000 })
    assert.match(test.stdout, /ℹ pass 1/)
    assert.match(test.stdout, /ℹ fail 0/)

    // It type-checks with the repo tsc.
    try {
      await execFileAsync(process.execPath, [resolve(repoRoot, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: dir, timeout: 120_000 })
    } catch (error) {
      assert.fail(`generated project does not type-check:\n${(error as { stdout?: string }).stdout ?? String(error)}`)
    }

    // The server entry (what `fct serve` / `fct start` run) answers on the PORT from the environment.
    const port = await freePort()
    const running = runNode(['bin/server.ts'], dir, cleanEnv({ PORT: String(port), APP_ENV: 'test' }))
    try {
      const ping = await waitForOk(`http://127.0.0.1:${port}/ping`, running)
      assert.equal(await ping.text(), 'pong')
      const live = await fetch(`http://127.0.0.1:${port}/health/live`)
      assert.equal(live.status, 200)
      const ready = await fetch(`http://127.0.0.1:${port}/health/ready`)
      assert.equal(ready.status, 200, running.output())
      const body = (await ready.json()) as { checks: Record<string, { ok: boolean }> }
      assert.equal(body.checks.database?.ok, true, 'the built-in database check passes on the SQLite default')
    } finally {
      await stop(running)
    }
  })

  it('refuses an existing directory with FCT_E099 and leaves it untouched', async () => {
    const parent = makeProject('new-exists', { 'blog/keep.txt': 'mine\n' })
    dirs.push(parent)
    const result = await fct(parent, 'new', 'blog', '--kit=api', '--json')
    assert.equal(result.code, 1)
    assert.match(result.stderr, /FCT_E099/)
    assert.equal(JSON.parse(result.stdout).error.code, 'FCT_E099')
    assert.equal(readFileSync(resolve(parent, 'blog/keep.txt'), 'utf8'), 'mine\n')
    assert.equal(existsSync(resolve(parent, 'blog/package.json')), false)
  })

  it('rejects bad names and unknown kits without writing anything', async () => {
    const parent = makeProject('new-bad')
    dirs.push(parent)
    for (const argv of [['new', '../escape'], ['new', 'Upper'], ['new', 'ok', '--kit=mobile'], ['new', 'ok', '--web', '--api'], ['new', 'ok', '--api', '--kit=web']]) {
      const result = await fct(parent, ...argv)
      assert.equal(result.code, 1, argv.join(' '))
      assert.match(result.stderr, /FCT_E061/)
    }
    writeFileSync(resolve(parent, '.probe'), '')
    assert.equal(existsSync(resolve(parent, 'ok')), false)
    assert.equal(existsSync(resolve(parent, 'escape')), false)
  })
})

describe('fct new --queue', () => {
  it('writes a working queue: the dependency, the config entry, the migration, an example job and the worker, and it type-checks', async () => {
    const parent = makeProject('new-queue')
    dirs.push(parent)
    const result = await fct(parent, 'new', 'demo-queue', '--queue', '--json')
    assert.equal(result.code, 0, result.stderr)
    const dir = resolve(parent, 'demo-queue')

    const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string>; dependencies: Record<string, string> }
    assert.equal(pkg.scripts.worker, 'node bin/worker.ts')
    assert.equal(pkg.dependencies['@factoria-js/queue'], `^${versionOf('queue')}`)
    const config = readFileSync(resolve(dir, 'factoria.config.ts'), 'utf8')
    assert.match(config, /queue\(\{ jobs: \[exampleJob\] \}\),/)
    assert.ok(config.indexOf('database({') < config.indexOf('queue({'), 'queue() comes after database()')
    assert.match(readFileSync(resolve(dir, 'database/migrations/20260101000001_create_queue_tables.ts'), 'utf8'), /export default queueMigration\(\)/)
    assert.match(readFileSync(resolve(dir, 'app/jobs/example.ts'), 'utf8'), /export const exampleJob = defineJob</)
    const worker = readFileSync(resolve(dir, 'bin/worker.ts'), 'utf8')
    assert.match(worker, /import \{ runWorker \} from '@factoria-js\/queue'/)
    assert.match(worker, /await app\.run\(\)/)
    assert.match(worker, /process\.exitCode = await runWorker\(app\)/)

    // The migration creates the queue tables, and the generated project type-checks with them.
    const env = cleanEnv({ APP_ENV: 'local', DB_DATABASE: 'storage/app.db' })
    const fctBin = resolve(repoRoot, 'packages/console/src/bin/fct.ts')
    const migrate = await execFileAsync(process.execPath, ['--no-warnings', fctBin, 'migrate'], { cwd: dir, env, timeout: 120_000 })
    assert.match(migrate.stdout, /20260101000001_create_queue_tables/)
    try {
      await execFileAsync(process.execPath, [resolve(repoRoot, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: dir, timeout: 120_000 })
    } catch (error) {
      assert.fail(`--queue project does not type-check:\n${(error as { stdout?: string }).stdout ?? String(error)}`)
    }
  })
})

const versionOf = (dir: string) => (JSON.parse(readFileSync(resolve(repoRoot, 'packages', dir, 'package.json'), 'utf8')) as { version: string }).version

describe('fct new version range', () => {
  it("pins each @factoria-js/* package to that package's own version, so a project made by a beta installs that beta and later its stable", async () => {
    const parent = makeProject('new-range')
    dirs.push(parent)
    assert.equal((await fct(parent, 'new', 'ranged', '--json')).code, 0)
    const pkg = JSON.parse(readFileSync(resolve(parent, 'ranged/package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> }
    const ranges = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }).filter(([name]) => name.startsWith('@factoria-js/'))
    assert.ok(ranges.length > 0)
    for (const [name, range] of ranges) assert.equal(range, `^${versionOf(name.slice('@factoria-js/'.length))}`, name)
  })
})

describe('fct new (web, the default)', () => {
  it('writes the web kit when no kit is given, and --web, --kit=web and --api pick as asked', async () => {
    const parent = makeProject('new-kits')
    dirs.push(parent)
    const deps = (dir: string) => Object.keys((JSON.parse(readFileSync(resolve(parent, dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies)
    for (const [dir, argv, web] of [['plain', [], true], ['flag', ['--web'], true], ['kit', ['--kit=web'], true], ['api', ['--api'], false]] as const) {
      const result = await fct(parent, 'new', dir, ...argv, '--json')
      assert.equal(result.code, 0, result.stderr)
      assert.equal((JSON.parse(result.stdout) as { kit: string }).kit, web ? 'web' : 'api', dir)
      for (const name of ['@factoria-js/view', '@factoria-js/template', '@factoria-js/security']) assert.equal(deps(dir).includes(name), web, `${dir}: ${name}`)
      assert.equal(existsSync(resolve(parent, dir, 'app/controllers/post.ts')), web, `${dir}: reference controller`)
      assert.ok(existsSync(resolve(parent, dir, 'README.md')), `${dir}: README`)
    }
  })

  it('creates a project whose README steps work: migrate, its tests pass, it type-checks, and its pages serve', async () => {
    const parent = makeProject('new-web')
    dirs.push(parent)
    const result = await fct(parent, 'new', 'demo-web', '--json')
    assert.equal(result.code, 0, result.stderr)
    const dir = resolve(parent, 'demo-web')

    // The reference feature, in the paths the make:* generators use.
    for (const file of [
      'app/routes.ts', 'app/controllers/home.ts', 'app/controllers/post.ts', 'app/models/post.ts', 'app/validators/post.ts',
      'app/middleware/share-layout-data.ts', 'database/migrations/20260101000000_create_posts.ts', 'resources/views/layouts/app.tpl.html',
      'resources/views/components/field.tpl.html', 'resources/views/posts/index.tpl.html', 'resources/views/posts/create.tpl.html',
      'resources/views/posts/show.tpl.html', 'tests/posts.test.ts', 'tests/support/app.ts', 'README.md',
      'public/app.js', '.github/workflows/release.yml',
    ]) {
      assert.ok(existsSync(resolve(dir, file)), file)
    }
    for (const folder of ['app/controllers', 'app/models', 'database/migrations', 'resources/views']) {
      assert.ok(!existsSync(resolve(dir, folder, '.gitkeep')), `${folder} holds files, so no placeholder`)
    }
    assert.match(readFileSync(resolve(dir, 'app/routes.ts'), 'utf8'), /router\.get\('\/app\.js'/)
    assert.match(readFileSync(resolve(dir, 'resources/views/layouts/app.tpl.html'), 'utf8'), /<script src="\/app\.js" defer><\/script>/)
    assert.match(readFileSync(resolve(dir, 'public/app.js'), 'utf8'), /data-confirm[\s\S]*data-stream/)
    assert.match(readFileSync(resolve(dir, '.env.example'), 'utf8'), /^CSRF_SECRET=$/m)
    const config = readFileSync(resolve(dir, 'factoria.config.ts'), 'utf8')
    for (const plugin of ['view()', 'template()', 'security({ csrf: { secret: process.env.CSRF_SECRET } })']) assert.ok(config.includes(plugin), plugin)
    const readme = readFileSync(resolve(dir, 'README.md'), 'utf8')
    for (const step of ['pnpm fct migrate', 'pnpm fct docs', 'pnpm fct make:model Invoice', 'pnpm fct make:migration create_invoices --diff', '/health/live', 'CSRF_SECRET']) assert.ok(readme.includes(step), `README: ${step}`)

    // The migration is exactly what the model needs: --diff finds nothing to add.
    const env = cleanEnv({ APP_ENV: 'local', DB_DATABASE: 'storage/app.db' })
    const fctBin = resolve(repoRoot, 'packages/console/src/bin/fct.ts')
    const migrate = await execFileAsync(process.execPath, ['--no-warnings', fctBin, 'migrate'], { cwd: dir, env, timeout: 120_000 })
    assert.match(migrate.stdout, /Migrated 20260101000000_create_posts/)
    const diff = await execFileAsync(process.execPath, ['--no-warnings', fctBin, 'make:migration', 'check', '--diff'], { cwd: dir, env, timeout: 120_000 })
    assert.match(diff.stdout, /Models and database match/)

    // The generated tests, untouched, pass; they run on an in-memory database, never storage/app.db.
    const test = await execFileAsync(process.execPath, ['--no-warnings', '--test', 'tests/**/*.test.ts'], { cwd: dir, env: cleanEnv(), timeout: 180_000 })
    assert.match(test.stdout, /ℹ pass 7/)
    assert.match(test.stdout, /ℹ fail 0/)

    try {
      await execFileAsync(process.execPath, [resolve(repoRoot, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: dir, timeout: 120_000 })
    } catch (error) {
      assert.fail(`generated web project does not type-check:\n${(error as { stdout?: string }).stdout ?? String(error)}`)
    }

    // A browser's view of it: pages render through the layout, the form posts with its CSRF token.
    const port = await freePort()
    const running = runNode(['bin/server.ts'], dir, cleanEnv({ PORT: String(port), APP_ENV: 'local', DB_DATABASE: 'storage/app.db' }))
    try {
      const home = await waitForOk(`http://127.0.0.1:${port}/`, running)
      assert.match(await home.text(), /class="brand">demo-web</)
      const form = await fetch(`http://127.0.0.1:${port}/posts/new`)
      const cookie = (form.headers.get('set-cookie') ?? '').split(';')[0]!
      const token = /name="_csrf" value="([^"]+)"/.exec(await form.text())?.[1]
      assert.ok(token !== undefined && cookie !== '', 'the form carries a CSRF token and sets its cookie')
      const post = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${port}/posts`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields) })
      assert.equal((await post({ title: 'No token', body: 'x' })).status, 403, 'no token, no same-origin header: refused')
      const invalid = await post({ _csrf: token!, title: 'Hi', body: '' }, { cookie })
      assert.equal(invalid.status, 422)
      assert.match(await invalid.text(), /value="Hi"/)
      const created = await post({ _csrf: token!, title: 'From a test', body: '<b>bold</b>', publish: '1' }, { cookie })
      assert.equal(created.status, 303)
      assert.equal(created.headers.get('location'), '/posts/from-a-test')
      const shown = await (await fetch(`http://127.0.0.1:${port}/posts/from-a-test`)).text()
      assert.match(shown, /&lt;b&gt;bold&lt;\/b&gt;/, 'what a user typed is escaped')
    } finally {
      await stop(running)
    }
  })
})
