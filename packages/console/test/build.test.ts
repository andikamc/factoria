import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { createKernel } from '../src/kernel.ts'
import { compileSource, rewriteSpecifiers } from '../src/commands/build.ts'
import { capture, cleanEnv, freePort, makeProject, removeProjects, runNode, stop, waitForOk } from './helpers.ts'

const execFileAsync = promisify(execFile)
const dirs: string[] = []

/** A view and its layout, for the view compilation tests. */
function viewFiles(): Record<string, string> {
  return {
    'resources/views/static.tpl.html': `<p>{{ 2 + 2 }}@if(true) ok@endif</p>`,
    'resources/views/page.tpl.html': `@layout('layouts.base')@section('content')<p>Hello</p>@endsection`,
    'resources/views/layouts/base.tpl.html': `<html>@yield('content')</html>`,
  }
}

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

describe('fct build --minify', () => {
  it('keeps exported names and .name, runs top-level side effects, and drops debugger', async () => {
    const { loadEsbuild, minifyFile } = await import('../src/minify.ts')
    const source = `export function foo() { debugger; return foo.name }\nexport class Bar {}\nglobalThis.ranCount = (globalThis.ranCount ?? 0) + 1\nglobalThis.ranCount += 10\n`
    const out = await minifyFile(await loadEsbuild(), compileSource(source), 'app/x.ts', false)
    assert.match(out.code, /export\{[^}]*\bfoo\b[^}]*\}/)
    assert.match(out.code, /export\{[^}]*\bBar\b[^}]*\}/)
    assert.doesNotMatch(out.code, /debugger/)
    const globals = globalThis as { ranCount?: number }
    const mod = await import(`data:text/javascript,${encodeURIComponent(out.code)}`)
    assert.equal(mod.foo.name, 'foo')
    assert.equal(mod.Bar.name, 'Bar')
    assert.equal(globals.ranCount, 11, 'top-level side effects still run')
    delete globals.ranCount
  })

  it('a missing esbuild fails with FCT_E098 and the way out', async () => {
    const { requireEsbuild } = await import('../src/minify.ts')
    await assert.rejects(requireEsbuild(async () => { throw new Error('Cannot find package esbuild') }), (error: { code?: string; message: string }) => {
      assert.equal(error.code, 'FCT_E098')
      assert.match(error.message, /--no-minify/)
      return true
    })
  })

  it('--no-minify --no-sourcemap writes the same files as the plain build', async () => {
    const dir = makeProject('no-minify', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--no-minify', '--no-sourcemap']), 0)
    assert.equal(readFileSync(resolve(dir, 'dist/bin/server.js'), 'utf8'), compileSource(appFiles()['bin/server.ts']!))
    assert.equal(readFileSync(resolve(dir, 'dist/app/greeting.js'), 'utf8'), compileSource(appFiles()['app/greeting.ts']!))
    assert.equal(existsSync(resolve(dir, 'dist/bin/server.js.map')), false)
    assert.doesNotMatch(readFileSync(resolve(dir, 'dist/bin/server.js'), 'utf8'), /sourceMappingURL/)
  })

  it('a minified build writes maps, and a throw in the build stack names the .ts file and line', async () => {
    const files = appFiles()
    files['app/boom.ts'] = `export function boom(): never {\n  throw new Error('boom from source')\n}\n`
    files['bin/server.ts'] = files['bin/server.ts']!.replace(`import { greeting }`, `import { boom } from '../app/boom.ts'\nimport { greeting }`).replace(`const message: Greeting = greeting('pong')`, `if (process.env.BOOM === '1') boom()\nconst message: Greeting = greeting('pong')`)
    const dir = makeProject('minify-maps', files)
    dirs.push(dir)
    const stdout = capture()
    assert.equal(await createKernel({ cwd: dir, stdout, stderr: capture() }).run(['build']), 0)
    assert.ok(existsSync(resolve(dir, 'dist/bin/server.js.map')))
    assert.match(readFileSync(resolve(dir, 'dist/bin/server.js'), 'utf8'), /\/\/# sourceMappingURL=server\.js\.map/)
    const map = JSON.parse(readFileSync(resolve(dir, 'dist/app/boom.js.map'), 'utf8')) as Record<string, unknown>
    assert.equal('sourcesContent' in map, false, 'the default build ships no original source')
    assert.doesNotMatch(readFileSync(resolve(dir, 'dist/app/boom.js.map'), 'utf8'), /boom from source/)
    const running = runNode(['--enable-source-maps', 'dist/bin/server.js'], dir, cleanEnv({ BOOM: '1', PORT: String(await freePort()) }))
    const exit = await running.exited
    assert.notEqual(exit.code, 0)
    assert.match(running.output(), /app\/boom\.ts:2/)
  })

  it('--sources-content embeds the original TypeScript in the map', async () => {
    const files = appFiles()
    files['app/boom.ts'] = `export function boom(): never {\n  throw new Error('boom from source')\n}\n`
    const dir = makeProject('sources-content', files)
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--sources-content']), 0)
    const map = JSON.parse(readFileSync(resolve(dir, 'dist/app/boom.js.map'), 'utf8')) as { sourcesContent?: string[] }
    assert.match(map.sourcesContent?.[0] ?? '', /boom from source/)
  })
})

describe('fct build and fct start', () => {
  it('builds a temp app that starts with node dist/bin/server.js and answers /ping from env config', async () => {
    const dir = makeProject('build', appFiles())
    dirs.push(dir)
    const stdout = capture()
    const stderr = capture()
    const code = await createKernel({ cwd: dir, stdout, stderr }).run(['build', '--json', '--no-minify'])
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

describe('fct build compiler integration', () => {
  it('writes dist/manifest.json with module entries, hashes and stats', async () => {
    const dir = makeProject('build-manifest', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--no-minify']), 0)
    const manifest = JSON.parse(readFileSync(resolve(dir, 'dist/manifest.json'), 'utf8')) as { modules: Record<string, { hash: string }>; stats: { totalModules: number } }
    assert.ok(manifest.modules['bin/server.ts'] !== undefined, 'server module is listed')
    assert.match(manifest.modules['bin/server.ts']!.hash, /^[0-9a-f]+$/)
    assert.ok(manifest.stats.totalModules >= 2)
  })

  it('compiles views into dist/views with IR optimizations, and --no-views skips them', async () => {
    const dir = makeProject('build-views', { ...appFiles(), ...viewFiles() })
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--no-minify']), 0)
    const views = JSON.parse(readFileSync(resolve(dir, 'dist/views/manifest.json'), 'utf8')) as { views: Record<string, { file: string; staticOnly: boolean }> }
    assert.equal(views.views['static']?.staticOnly, true)
    assert.ok(views.views['static']?.file !== undefined)
    assert.ok(existsSync(resolve(dir, 'dist/views', views.views['static']!.file)))
    assert.equal(views.views['page']?.staticOnly, false)

    const skipped = makeProject('build-no-views', { ...appFiles(), ...viewFiles() })
    dirs.push(skipped)
    assert.equal(await createKernel({ cwd: skipped, stdout: capture(), stderr: capture() }).run(['build', '--no-minify', '--no-views']), 0)
    assert.equal(existsSync(resolve(skipped, 'dist/views')), false)
  })

  it('the second build reports cache hits, and --no-cache recompiles everything', async () => {
    const dir = makeProject('build-cache', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--no-minify', '--json']), 0)
    const second = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: second, stderr: capture() }).run(['build', '--no-minify', '--json']), 0)
    assert.match(second.output, /"cached":\s*[1-9]/)

    const fresh = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: fresh, stderr: capture() }).run(['build', '--no-minify', '--no-cache', '--json']), 0)
    assert.match(fresh.output, /"cached":\s*0/)
  })

  it('a broken relative import in a .ts file fails with FCT_E098 and keeps the previous dist', async () => {
    const dir = makeProject('build-broken-import', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--no-minify']), 0)
    writeFileSync(resolve(dir, 'app/broken-import.ts'), `import { nothing } from './missing.ts'\nexport { nothing }\n`)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['build', '--no-minify']), 1)
    assert.match(stderr.output, /FCT_E098/)
    assert.ok(existsSync(resolve(dir, 'dist/bin/server.js')), 'previous build is kept')
  })

  it('a broken @layout in a view fails with FCT_E098 and keeps the previous dist', async () => {
    const dir = makeProject('build-broken-layout', { ...appFiles(), ...viewFiles() })
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--no-minify']), 0)
    writeFileSync(resolve(dir, 'resources/views/static.tpl.html'), `@layout('missing')@section('content')x@endsection`)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['build', '--no-minify']), 1)
    assert.match(stderr.output, /FCT_E098/)
    assert.ok(existsSync(resolve(dir, 'dist/bin/server.js')), 'previous build is kept')
  })
})

describe('fct build --docker', () => {
  it('writes a multi-stage non-root Dockerfile and a .dockerignore that excludes .env*', async () => {
    const dir = makeProject('docker', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--docker', '--no-minify']), 0)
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
    for (const line of ['.env*', 'node_modules', '.git', '.factoria']) assert.ok(ignore.includes(line), line)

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
