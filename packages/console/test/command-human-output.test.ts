import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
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
  }
}

const tmpBase = resolve('packages/console/test/.tmp')

function writeConfig(dir: string, source: string): void {
  writeFileSync(resolve(dir, 'factoria.config.ts'), source, 'utf8')
}

describe('Built-in command human output and error paths', () => {
  const dirs: string[] = []

  function makeDir(prefix: string): string {
    mkdirSync(tmpBase, { recursive: true })
    const dir = mkdtempSync(resolve(tmpBase, prefix))
    dirs.push(dir)
    return dir
  }

  before(() => {
    mkdirSync(tmpBase, { recursive: true })
  })

  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    try {
      if (existsSync(tmpBase) && readdirSync(tmpBase).length === 0) {
        rmSync(tmpBase, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup races across parallel files
    }
  })

  it('explain prints human output for a known code', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: makeDir('explain-'), stdout, stderr })

    const code = await kernel.run(['explain', 'FCT_E001'])
    assert.equal(code, 0)
    assert.match(stdout.output, /^FCT_E001: Dependency cycle \(HTTP \d+\)\n/)
    assert.match(stdout.output, /dependency cycle/)
    assert.match(stdout.output, /\nFix: /)
  })

  it('explain suggests nearest codes for an unknown code and exits 1', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: makeDir('explain-unknown-'), stdout, stderr })

    const code = await kernel.run(['explain', 'FCT_E01'])
    assert.equal(code, 1)
    assert.match(stderr.output, /FCT_E061: Unknown error code "FCT_E01"\. Did you mean: /)
    assert.match(stderr.output, /FCT_E0\d\d/)
  })

  it('explain --json for an unknown code emits the error shape', async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: makeDir('explain-json-unknown-'), stdout, stderr })

    const code = await kernel.run(['explain', 'NOPE', '--json'])
    assert.equal(code, 1)
    const json = JSON.parse(stdout.output)
    assert.equal(json.error.code, 'FCT_E061')
    assert.match(json.error.message, /Unknown error code "NOPE"/)
  })

  it('plugin:list prints a table with hooks, extensions and bindings', async () => {
    const dir = makeDir('plugin-table-')
    writeConfig(
      dir,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const richPlugin = definePlugin({
  name: 'rich-plugin',
  boot({ hooks, extend, container }) {
    hooks.on('app:ready', () => {})
    extend.command({ name: 'rich:hello', description: 'Rich hello' })
    container.instance('rich.value', 42)
  },
})

export default defineConfig({
  name: 'plugin-table-app',
  plugins: [richPlugin()],
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['plugin:list'])
    assert.equal(code, 0)
    const lines = stdout.output.split('\n')
    const header = lines[0]!
    for (const column of ['order', 'name', 'kind', 'scope', 'requires', 'hooks', 'extensions', 'bindings']) {
      assert.match(header, new RegExp(`\\b${column}\\b`))
    }
    const row = lines.find((line) => line.includes('rich-plugin'))
    assert.ok(row, 'rich-plugin row is printed')
    assert.match(row, /app:ready/)
    assert.match(row, /command: object/)
    assert.match(row, /rich\.value/)
  })

  it('plugin:list prints a placeholder when no plugins are registered', async () => {
    const dir = makeDir('plugin-empty-')
    writeConfig(dir, `import { defineConfig } from '@factoria-js/core'\n\nexport default defineConfig({ plugins: [] })\n`)

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['plugin:list'])
    assert.equal(code, 0)
    assert.equal(stdout.output, 'No plugins registered.\n')
  })

  it('env:check prints ok for a passing env', async () => {
    const dir = makeDir('env-ok-')
    writeConfig(dir, `import { defineConfig } from '@factoria-js/core'\n\nexport default defineConfig({ name: 'env-ok' })\n`)
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr, env: {} })

    const code = await kernel.run(['env:check'])
    assert.equal(code, 0)
    assert.equal(stdout.output, 'ok\n')
  })

  it('env:check prints each issue on stderr and exits 1 for a failing env', async () => {
    const dir = makeDir('env-fail-')
    writeConfig(
      dir,
      `import { defineConfig } from '@factoria-js/core'
import { defineEnv, Env } from '@factoria-js/core'

export default defineConfig({
  name: 'env-app',
  env: defineEnv({
    REQUIRED_ONE: Env.string(),
    REQUIRED_TWO: Env.url(),
  }),
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr, env: {} })

    const code = await kernel.run(['env:check'])
    assert.equal(code, 1)
    assert.match(stderr.output, /REQUIRED_ONE: /)
    assert.match(stderr.output, /REQUIRED_TWO: /)
    assert.equal(stdout.output, '')
  })

  it('env:check --json lists both issues for a failing env', async () => {
    const dir = makeDir('env-fail-json-')
    writeConfig(
      dir,
      `import { defineConfig } from '@factoria-js/core'
import { defineEnv, Env } from '@factoria-js/core'

export default defineConfig({
  name: 'env-app',
  env: defineEnv({
    REQUIRED_ONE: Env.string(),
    REQUIRED_TWO: Env.url(),
  }),
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr, env: {} })

    const code = await kernel.run(['env:check', '--json'])
    assert.equal(code, 1)
    const json = JSON.parse(stdout.output)
    assert.equal(json.ok, false)
    assert.deepEqual(
      json.issues.map((i: { key: string }) => i.key),
      ['REQUIRED_ONE', 'REQUIRED_TWO'],
    )
  })

  it('about prints a human table', async () => {
    const dir = makeDir('about-')
    writeConfig(dir, `import { defineConfig } from '@factoria-js/core'\n\nexport default defineConfig({ name: 'about-app' })\n`)

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['about'])
    assert.equal(code, 0)
    assert.match(stdout.output, /^property\s+value/m)
    assert.match(stdout.output, /Application\s+about-app/)
    assert.match(stdout.output, /Environment\s+/)
    assert.match(stdout.output, /Debug\s+(true|false)/)
    assert.match(stdout.output, /API Version\s+/)
    assert.match(stdout.output, new RegExp(`Node Version\\s+${process.version.replace(/\./g, '\\.')}`))
    assert.match(stdout.output, /Plugins\s+\d+/)
    assert.match(stdout.output, /Bindings\s+\d+/)
  })

  it('route:list prints a human message when no router is bound', async () => {
    const dir = makeDir('route-none-')
    writeConfig(dir, `import { defineConfig } from '@factoria-js/core'\n\nexport default defineConfig({ name: 'no-http' })\n`)

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['route:list'])
    assert.equal(code, 0)
    assert.equal(stdout.output, 'No HTTP router registered (install and configure @factoria-js/http).\n')
  })

  it('route:list prints a table and JSON for real routes bound through @factoria-js/http', async () => {
    const dir = makeDir('route-real-')
    writeConfig(
      dir,
      `import { defineConfig } from '@factoria-js/core'
import { defineRoutes, get, http, post } from '@factoria-js/http'

export default defineConfig({
  name: 'route-app',
  plugins: [
    http({
      routes: [
        defineRoutes((r) => {
          r.add(get('/users/:id', () => 'user'))
          r.add(post('/users', () => 'created'))
        }),
      ],
    }),
  ],
})
`,
    )

    const humanOut = createCapture()
    const humanErr = createCapture()
    const human = createKernel({ cwd: dir, stdout: humanOut, stderr: humanErr })
    assert.equal(await human.run(['route:list']), 0)
    assert.match(humanOut.output, /method\s+pattern\s+name\s+middleware/)
    assert.match(humanOut.output, /GET\s+\/users\/:id\s+-\s+-/)
    assert.match(humanOut.output, /POST\s+\/users\s+-\s+-/)

    const jsonOut = createCapture()
    const jsonErr = createCapture()
    const json = createKernel({ cwd: dir, stdout: jsonOut, stderr: jsonErr })
    assert.equal(await json.run(['route:list', '--json']), 0)
    const parsed = JSON.parse(jsonOut.output)
    assert.deepEqual(
      parsed.map((r: { method: string; pattern: string }) => `${r.method} ${r.pattern}`),
      ['GET /users/:id', 'POST /users'],
    )
  })

  it('route:types writes .factoria/types/routes.d.ts for named routes', async () => {
    const dir = makeDir('route-types-')
    writeConfig(
      dir,
      `import { defineConfig } from '@factoria-js/core'
import { defineRoutes, get, http } from '@factoria-js/http'

export default defineConfig({
  name: 'route-types-app',
  plugins: [
    http({
      routes: [
        defineRoutes((r) => {
          r.add(get('/users/:id', { name: 'users.show' }, () => 'user'))
          r.add(get('/ping', () => 'pong'))
        }),
      ],
    }),
  ],
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })
    assert.equal(await kernel.run(['route:types', '--json']), 0, stderr.output)
    const result = JSON.parse(stdout.output) as { file: string; routes: number }
    assert.equal(result.routes, 1)
    const generated = readFileSync(resolve(dir, '.factoria/types/routes.d.ts'), 'utf8')
    assert.match(generated, /declare module '@factoria-js\/http'/)
    assert.match(generated, /'users\.show': \{ id: string \| number \}/)
  })

  it('route:types fails without the http plugin', async () => {
    const dir = makeDir('route-types-none-')
    writeConfig(dir, `import { defineConfig } from '@factoria-js/core'\n\nexport default defineConfig({ name: 'no-http' })\n`)
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })
    assert.equal(await kernel.run(['route:types']), 1)
    assert.match(stderr.output, /FCT_E061/)
  })

  it('F8: a command boots the project once and shuts it down afterwards', async () => {
    const dir = makeDir('single-boot-')
    const counter = resolve(dir, 'counter.json')
    writeConfig(
      dir,
      `import { readFileSync, writeFileSync } from 'node:fs'
import { defineConfig, defineProvider } from '@factoria-js/core'

const file = ${JSON.stringify(counter)}
const bump = (key) => {
  const state = JSON.parse(readFileSync(file, 'utf8'))
  state[key] += 1
  writeFileSync(file, JSON.stringify(state))
}

export default defineConfig({
  name: 'single-boot',
  providers: [defineProvider({ name: 'counter', boot: () => bump('boots'), shutdown: () => bump('shutdowns') })],
})
`,
    )

    for (const argv of [['about', '--json'], ['plugin:list'], ['no-such-command']]) {
      writeFileSync(counter, JSON.stringify({ boots: 0, shutdowns: 0 }))
      const kernel = createKernel({ cwd: dir, stdout: createCapture(), stderr: createCapture() })
      await kernel.run(argv)
      const state = JSON.parse(readFileSync(counter, 'utf8')) as { boots: number; shutdowns: number }
      // Unknown commands boot once to look for plugin commands; every boot is paired with a shutdown.
      assert.deepEqual(state, { boots: 1, shutdowns: 1 }, argv.join(' '))
    }

    writeFileSync(counter, JSON.stringify({ boots: 0, shutdowns: 0 }))
    await createKernel({ cwd: dir, stdout: createCapture(), stderr: createCapture() }).run(['explain', 'FCT_E001'])
    assert.deepEqual(JSON.parse(readFileSync(counter, 'utf8')), { boots: 0, shutdowns: 0 }, 'explain needs no app')
  })

  it('F11: config:show redacts URL passwords, pass/key fragments and credential spellings', async () => {
    const dir = makeDir('config-redact-')
    writeConfig(
      dir,
      `import { defineConfig } from '@factoria-js/core'

export default defineConfig({
  name: 'redact-app',
  config: {
    app: { name: 'demo' },
    database: { url: 'postgres://app:DBPW@db/app', pass: 'PW2', password: 'PW3', host: 'db' },
    stripe: { key: 'sk_live_x' },
    auth: { access_token: 'AT', clientSecret: 'CS' },
  },
})
`,
    )
    const stdout = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr: createCapture() })
    assert.equal(await kernel.run(['config:show', '--json']), 0)
    const shown = JSON.parse(stdout.output) as Record<string, Record<string, unknown>>
    assert.equal(shown.app?.name, 'demo')
    assert.equal(shown.database?.host, 'db')
    assert.doesNotMatch(String(shown.database?.url), /DBPW/)
    for (const value of [shown.database?.pass, shown.database?.password, shown.stripe?.key, shown.auth?.access_token, shown.auth?.clientSecret]) {
      assert.equal(value, '[REDACTED]')
    }

    const byPath = createCapture()
    assert.equal(await createKernel({ cwd: dir, stdout: byPath, stderr: createCapture() }).run(['config:show', 'auth.access_token', '--json']), 0)
    assert.equal(JSON.parse(byPath.output), '[REDACTED]')
  })

  it('check prints pass, warn and fail results and exits 1 on fail', async () => {
    const dir = makeDir('check-human-')
    writeConfig(
      dir,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const checkPlugin = definePlugin({
  name: 'check-plugin',
  boot({ extend }) {
    extend.check(() => [
      { id: 'test.passing', title: 'Passing check', run: () => ({ status: 'pass' }) },
      { id: 'test.warning', title: 'Warning check', run: () => ({ status: 'warn', message: 'careful', hint: 'be nice' }) },
      { id: 'test.failing', title: 'Failing check', run: () => ({ status: 'fail', message: 'broken' }) },
    ])
  },
})

export default defineConfig({
  name: 'check-app',
  plugins: [checkPlugin()],
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['check'])
    assert.equal(code, 1)
    assert.match(stdout.output, /✔ test\.passing - Passing check/)
    assert.match(stdout.output, /\[WARN\] test\.warning: careful \(be nice\)/)
    assert.match(stderr.output, /\[FAIL\] test\.failing: broken/)
  })

  it('check --skip and FCT_SILENCED_CHECKS silence checks by id', async () => {
    const dir = makeDir('check-skip-')
    writeConfig(
      dir,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const checkPlugin = definePlugin({
  name: 'skip-plugin',
  boot({ extend }) {
    extend.check(() => [
      { id: 'test.one', title: 'One', run: () => ({ status: 'fail', message: 'one broke' }) },
      { id: 'test.two', title: 'Two', run: () => ({ status: 'fail', message: 'two broke' }) },
      { id: 'test.three', title: 'Three', run: () => ({ status: 'pass' }) },
    ])
  },
})

export default defineConfig({
  name: 'skip-app',
  plugins: [checkPlugin()],
})
`,
    )

    const previous = process.env.FCT_SILENCED_CHECKS
    process.env.FCT_SILENCED_CHECKS = ' test.two , ,'
    try {
      const stdout = createCapture()
      const stderr = createCapture()
      const kernel = createKernel({ cwd: dir, stdout, stderr })
      const code = await kernel.run(['check', '--skip', 'test.one', '--json'])
      assert.equal(code, 0)
      const json = JSON.parse(stdout.output)
      const testIds = json.checks
        .map((c: { id: string }) => c.id)
        .filter((id: string) => id.startsWith('test.'))
      assert.deepEqual(testIds, ['test.three'])
    } finally {
      if (previous === undefined) delete process.env.FCT_SILENCED_CHECKS
      else process.env.FCT_SILENCED_CHECKS = previous
    }
  })

  it('check accepts a lazy loader that resolves to { default: check }', async () => {
    const dir = makeDir('check-lazy-')
    writeConfig(
      dir,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const checkPlugin = definePlugin({
  name: 'lazy-check-plugin',
  boot({ extend }) {
    extend.check(async () => ({
      default: { id: 'test.lazy', title: 'Lazy', run: () => ({ status: 'pass' }) },
    }))
  },
})

export default defineConfig({
  name: 'lazy-app',
  plugins: [checkPlugin()],
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['check', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    assert.ok(json.checks.some((c: { id: string; status: string }) => c.id === 'test.lazy' && c.status === 'pass'))
  })

  it('check reports a throwing check as fail with its message', async () => {
    const dir = makeDir('check-throw-')
    writeConfig(
      dir,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

const checkPlugin = definePlugin({
  name: 'throwing-plugin',
  boot({ extend }) {
    extend.check({
      id: 'test.throws',
      title: 'Throws',
      run() {
        throw new Error('kaboom')
      },
    })
  },
})

export default defineConfig({
  name: 'throw-app',
  plugins: [checkPlugin()],
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['check', '--json'])
    assert.equal(code, 1)
    const json = JSON.parse(stdout.output)
    const item = json.checks.find((c: { id: string }) => c.id === 'test.throws')
    assert.equal(item.status, 'fail')
    assert.equal(item.message, 'kaboom')
  })

  it('check warns on plugins without type declarations and on internal imports', async () => {
    const dir = makeDir('check-plugin-meta-')
    const typed = resolve(dir, 'node_modules', 'typed-plugin')
    mkdirSync(typed, { recursive: true })
    writeFileSync(
      resolve(typed, 'package.json'),
      JSON.stringify({ name: 'typed-plugin', exports: { '.': { import: { types: './i.d.ts', default: './i.js' } } } }),
    )
    const untyped = resolve(dir, 'node_modules', 'untyped-plugin')
    mkdirSync(untyped, { recursive: true })
    writeFileSync(resolve(untyped, 'package.json'), JSON.stringify({ name: 'untyped-plugin', main: 'index.js' }))
    writeFileSync(resolve(untyped, 'index.ts'), `import { x } from '@factoria-js/core/internal'\nexport const y = x\n`, 'utf8')
    writeConfig(
      dir,
      `import { defineConfig, definePlugin } from '@factoria-js/core'

export default defineConfig({
  name: 'meta-app',
  plugins: [definePlugin({ name: 'typed-plugin', boot() {} })(), definePlugin({ name: 'untyped-plugin', boot() {} })()],
})
`,
    )

    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })

    const code = await kernel.run(['check', '--json'])
    assert.equal(code, 0)
    const json = JSON.parse(stdout.output)
    const types = json.checks.find((c: { id: string }) => c.id === 'console.plugin_types')
    assert.equal(types.status, 'warn')
    assert.match(types.message, /Plugin "untyped-plugin" has no type declarations/)
    const internal = json.checks.find((c: { id: string }) => c.id === 'console.internal_imports')
    assert.equal(internal.status, 'warn')
    assert.match(internal.message, /Plugin "untyped-plugin" imports internal APIs in index\.ts: @factoria-js\/core\/internal/)
  })

  it('kernel: a non-Factoria error from a command exits 1 with message on stderr', async () => {
    const dir = makeDir('kernel-plain-')
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })
    const { defineCommand } = await import('../src/command.ts')
    kernel.register(
      defineCommand('boom', {
        description: 'Throws a plain error',
        run() {
          throw new Error('plain failure')
        },
      }),
    )

    const code = await kernel.run(['boom'])
    assert.equal(code, 1)
    assert.match(stderr.output, /^plain failure\n/)
    assert.equal(stdout.output, '')
  })

  it('kernel: --json error for a non-Factoria error uses code ERROR', async () => {
    const dir = makeDir('kernel-plain-json-')
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })
    const { defineCommand } = await import('../src/command.ts')
    kernel.register(
      defineCommand('boom-json', {
        description: 'Throws a plain error',
        run() {
          throw new Error('plain json failure')
        },
      }),
    )

    const code = await kernel.run(['boom-json', '--json'])
    assert.equal(code, 1)
    const json = JSON.parse(stdout.output)
    assert.deepEqual(json, { error: { code: 'ERROR', message: 'plain json failure' } })
  })

  it('kernel: a FactoriaError from a command prints code, hint and --json error shape', async () => {
    const dir = makeDir('kernel-factoria-')
    const stdout = createCapture()
    const stderr = createCapture()
    const kernel = createKernel({ cwd: dir, stdout, stderr })
    const { defineCommand } = await import('../src/command.ts')
    const { FactoriaError } = await import('@factoria-js/core')
    kernel.register(
      defineCommand('boom-factoria', {
        description: 'Throws a factoria error',
        run() {
          throw new FactoriaError('FCT_E061', 'custom message')
        },
      }),
    )

    const code = await kernel.run(['boom-factoria', '--json'])
    assert.equal(code, 1)
    assert.match(stderr.output, /FCT_E061: custom message/)
    assert.match(stderr.output, /Hint: Run `fct explain FCT_E061` for details\./)
    const json = JSON.parse(stdout.output)
    assert.deepEqual(json, { error: { code: 'FCT_E061', message: 'custom message' } })
  })
})
