import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createKernel } from '../src/kernel.ts'
import { compileSource, rewriteSpecifiers } from '../src/commands/build.ts'
import { capture, cleanEnv, freePort, makeProject, removeProjects, runNode, stop, waitForOk } from './helpers.ts'

const execFileAsync = promisify(execFile)
const dirs: string[] = []

/** An app with erasable TypeScript, a relative `.ts` import, and config read from the environment. */
function appFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: 'build-app', version: '0.0.0', type: 'module', scripts: { build: 'fct build' } }),
    'factoria.config.ts': `export default { name: 'build-app' }\n`,
    'bin/server.ts': `import { createServer } from 'node:http'
import { greeting } from '../app/greeting.ts'
import type { Greeting } from '../app/greeting.ts'

const message: Greeting = greeting('pong')
const port: number = Number(process.env.PORT)
const server = createServer((req, res) => {
  if (req.url === '/ping') {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(message + ':' + (process.env.APP_ENV ?? ''))
  } else {
    res.writeHead(404).end()
  }
})
server.listen(port, '127.0.0.1')
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`,
    'app/greeting.ts': `export type Greeting = string\nexport function greeting(word: string): Greeting {\n  return word\n}\n`,
    '.env': 'SECRET=do-not-bake\n',
    '.env.production': 'SECRET=do-not-bake\n',
    'tests/skipped.test.ts': `throw new Error('tests are not built')\n`,
  }
}

after(() => removeProjects(dirs))

describe('specifier rewriting', () => {
  it('rewrites relative .ts specifiers only', () => {
    const code = `import a from './a.ts'\nimport type { B } from "../b.ts"\nexport * from './c.ts'\nawait import('./d.ts')\nimport 'node:fs'\nimport x from 'pkg/file.ts'\nconst s = "./not-an-import.ts"\n`
    const out = rewriteSpecifiers(code)
    assert.match(out, /from '\.\/a\.js'/)
    assert.match(out, /from "\.\.\/b\.js"/)
    assert.match(out, /from '\.\/c\.js'/)
    assert.match(out, /import\('\.\/d\.js'\)/)
    assert.match(out, /from 'pkg\/file\.ts'/)
    assert.match(out, /const s = "\.\/not-an-import\.ts"/)
  })

  it('strips types', () => {
    assert.equal(compileSource('const a: number = 1\n').trim().replace(/\s+/g, ' '), 'const a = 1')
  })
})

describe('fct build and fct start', () => {
  it('builds a temp app that starts with node dist/bin/server.js and answers /ping from env config', async () => {
    const dir = makeProject('build', appFiles())
    dirs.push(dir)
    const stdout = capture()
    const stderr = capture()
    const code = await createKernel({ cwd: dir, stdout, stderr }).run(['build', '--json'])
    assert.equal(code, 0, stderr.output)

    assert.ok(existsSync(resolve(dir, 'dist/bin/server.js')))
    assert.ok(existsSync(resolve(dir, 'dist/app/greeting.js')))
    assert.ok(existsSync(resolve(dir, 'dist/package.json')))
    assert.equal(existsSync(resolve(dir, 'dist/.env')), false, '.env is never copied')
    assert.equal(existsSync(resolve(dir, 'dist/.env.production')), false)
    assert.equal(existsSync(resolve(dir, 'dist/tests')), false, 'tests are not built')
    const server = readFileSync(resolve(dir, 'dist/bin/server.js'), 'utf8')
    assert.match(server, /from '\.\.\/app\/greeting\.js'/)
    assert.doesNotMatch(server, /do-not-bake/)
    assert.doesNotMatch(server, /: number|import type/)

    const port = await freePort()
    const running = runNode(['dist/bin/server.js'], dir, cleanEnv({ PORT: String(port), APP_ENV: 'from-env' }))
    try {
      const response = await waitForOk(`http://127.0.0.1:${port}/ping`, running)
      assert.equal(await response.text(), 'pong:from-env')
    } finally {
      await stop(running)
    }
  })

  it('fct start runs the build and forwards SIGTERM to it', async () => {
    const dir = makeProject('start', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build']), 0)

    const port = await freePort()
    const running = runNode([resolve(import.meta.dirname, '../src/bin/fct.ts'), 'start'], dir, cleanEnv({ PORT: String(port) }))
    try {
      assert.equal(await (await waitForOk(`http://127.0.0.1:${port}/ping`, running)).text(), 'pong:')
      running.child.kill('SIGTERM')
      const exit = await Promise.race([running.exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`fct start did not exit:\n${running.output()}`)), 10_000).unref())])
      assert.equal(exit.code, 0)
    } finally {
      await stop(running)
    }
  })

  it('acceptance: fct start --permission runs the app with only the grants it needs', async () => {
    const files = appFiles()
    // The app also tries what it must not do; each attempt reports its outcome on /probe.
    files['bin/server.ts'] = `${files['bin/server.ts']!.replace("if (req.url === '/ping') {", `if (req.url === '/probe') {
    const { writeFileSync, readFileSync } = await import('node:fs')
    const { execFileSync } = await import('node:child_process')
    const attempt = (fn: () => unknown): string => { try { fn(); return 'allowed' } catch (error) { return (error as { code?: string }).code ?? 'denied' } }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      writeOutside: attempt(() => writeFileSync(process.cwd() + '/../escape.txt', 'x')),
      writeStorage: attempt(() => writeFileSync(process.cwd() + '/storage/ok.txt', 'x')),
      readOutside: attempt(() => readFileSync('/etc/hosts')),
      childProcess: attempt(() => execFileSync('true')),
    }))
    return
  }
  if (req.url === '/ping') {`).replace('const server = createServer((req, res) => {', 'const server = createServer(async (req, res) => {')}`
    files['storage/.keep'] = ''
    const dir = makeProject('permission', files)
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build']), 0)
    const port = await freePort()
    const running = runNode([resolve(import.meta.dirname, '../src/bin/fct.ts'), 'start', '--permission', '--allow-write', 'storage'], dir, cleanEnv({ PORT: String(port) }))
    try {
      assert.equal(await (await waitForOk(`http://127.0.0.1:${port}/ping`, running)).text(), 'pong:', 'the app serves HTTP with the minimal grants')
      const probe = (await (await fetch(`http://127.0.0.1:${port}/probe`)).json()) as Record<string, string>
      assert.deepEqual(probe, { writeOutside: 'ERR_ACCESS_DENIED', writeStorage: 'allowed', readOutside: 'ERR_ACCESS_DENIED', childProcess: 'ERR_ACCESS_DENIED' })
    } finally {
      // SIGTERM first: fct forwards it to the app. A SIGKILL would orphan the app, which keeps the pipe open.
      running.child.kill('SIGTERM')
      await Promise.race([running.exited, new Promise((resolve) => setTimeout(resolve, 10_000).unref())])
      await stop(running)
    }
  })

  it('acceptance: fct build --sea makes a binary that serves the app without Node', { timeout: 240_000 }, async () => {
    const dir = makeProject('sea', appFiles())
    dirs.push(dir)
    const stdout = capture()
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout, stderr }).run(['build', '--sea', '--json']), 0, stderr.output)
    // --json prints one pretty-printed result object; the success lines go elsewhere.
    const text = stdout.output
    const { sea } = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { sea: string }
    assert.ok(existsSync(sea))
    const port = await freePort()
    // No node on PATH and an empty environment: the binary carries its own runtime and code.
    const running = runNode([], dir, { PORT: String(port), APP_ENV: 'sea', PATH: '/usr/bin:/bin' }, sea)
    try {
      assert.equal(await (await waitForOk(`http://127.0.0.1:${port}/ping`, running)).text(), 'pong:sea')
    } finally {
      running.child.kill('SIGTERM')
      await Promise.race([running.exited, new Promise((resolve) => setTimeout(resolve, 10_000).unref())])
      await stop(running)
    }
  })

  it('fct start without a build fails with FCT_E098', async () => {
    const dir = makeProject('start-missing', appFiles())
    dirs.push(dir)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['start']), 1)
    assert.match(stderr.output, /FCT_E098/)
  })

  it('a source that cannot be compiled fails with FCT_E098 and keeps the previous build', async () => {
    const dir = makeProject('build-fail', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build']), 0)
    writeFileSync(resolve(dir, 'app/broken.ts'), `enum Color { Red }\nexport { Color }\n`)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['build']), 1)
    assert.match(stderr.output, /FCT_E098/)
    assert.match(stderr.output, /app\/broken\.ts/)
    assert.ok(existsSync(resolve(dir, 'dist/bin/server.js')), 'previous build is kept')
  })

  it('refuses an --out outside the project', async () => {
    const dir = makeProject('build-out', appFiles())
    dirs.push(dir)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['build', '--out', '../escape']), 1)
    assert.match(stderr.output, /FCT_E098/)
  })
})

describe('fct build --docker', () => {
  it('writes a multi-stage non-root Dockerfile and a .dockerignore that excludes .env*', async () => {
    const dir = makeProject('docker', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--docker']), 0)
    const file = readFileSync(resolve(dir, 'Dockerfile'), 'utf8')
    assert.match(file, /^FROM node:26-alpine AS build$/m)
    assert.match(file, /^FROM node:26-alpine AS runtime$/m)
    assert.match(file, /^USER node$/m)
    assert.match(file, /^ENV NODE_ENV=production$/m)
    assert.match(file, /^CMD \["node", "dist\/bin\/server\.js"\]$/m)
    assert.doesNotMatch(file, /COPY[^\n]*\.env/)
    // No @factoria-js/health in this app: a check against /health/live would mark a healthy container unhealthy.
    assert.doesNotMatch(file, /HEALTHCHECK/)
    const ignore = readFileSync(resolve(dir, '.dockerignore'), 'utf8').split('\n')
    for (const line of ['.env*', 'node_modules', '.git']) assert.ok(ignore.includes(line), line)

    // A second run never overwrites an edited Dockerfile.
    writeFileSync(resolve(dir, 'Dockerfile'), '# mine\n')
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--docker']), 0)
    assert.equal(readFileSync(resolve(dir, 'Dockerfile'), 'utf8'), '# mine\n')
  })

  it('adds a HEALTHCHECK on /health/live when the app depends on @factoria-js/health', async () => {
    const dir = makeProject('docker-health', {
      ...appFiles(),
      'package.json': JSON.stringify({ name: 'health-app', version: '0.0.0', type: 'module', dependencies: { '@factoria-js/health': '^1.0.0' } }),
    })
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--docker']), 0)
    assert.match(readFileSync(resolve(dir, 'Dockerfile'), 'utf8'), /^HEALTHCHECK [^\n]*\\\n {2}CMD node -e "fetch\('http:\/\/127\.0\.0\.1:' \+ \(process\.env\.PORT \|\| 3000\) \+ '\/health\/live'\)/m)
  })

  const dockerSkip = process.env.FCT_DOCKER === '0' ? 'FCT_DOCKER=0' : undefined
  it('the generated image runs as a non-root user', { skip: dockerSkip, timeout: 300_000 }, async (t) => {
    try {
      await execFileAsync('docker', ['info'], { timeout: 20_000 })
      // The generated Dockerfile mounts a build secret, which only BuildKit accepts: the legacy builder refuses it.
      await execFileAsync('docker', ['buildx', 'version'], { timeout: 20_000 })
      await execFileAsync('docker', ['pull', '-q', 'node:26-alpine'], { timeout: 180_000 })
    } catch (error) {
      t.skip(`docker, BuildKit (docker buildx) or the node:26-alpine base image is not available (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`)
      return
    }
    // Dependency-free app, so the build stage needs no registry and no `fct` binary. `dist` is in
    // .dockerignore, so the image must produce it itself: the build script only copies the entry with busybox tools.
    const dir = makeProject('docker-image', {
      ...appFiles(),
      'package.json': JSON.stringify({ name: 'docker-app', version: '0.0.0', type: 'module', scripts: { build: 'mkdir -p dist/bin && cp bin/server.ts dist/bin/server.js' } }),
    })
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--docker']), 0)
    const tag = `factoria-build-test-${process.pid}`
    try {
      await execFileAsync('docker', ['build', '-q', '-t', tag, dir], { timeout: 240_000 })
      const { stdout } = await execFileAsync('docker', ['run', '--rm', '--entrypoint', 'id', tag, '-u'], { timeout: 60_000 })
      assert.notEqual(stdout.trim(), '0')
    } finally {
      await execFileAsync('docker', ['rmi', '-f', tag]).catch(() => undefined)
    }
  })
})
