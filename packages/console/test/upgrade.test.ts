import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { join } from 'node:path'
import { after, it } from 'node:test'
import { promisify } from 'node:util'
import { createKernel } from '../src/kernel.ts'
import { capture, makeProject, removeProjects } from './helpers.ts'

const run = promisify(execFile)
const dirs: string[] = []
after(() => removeProjects(dirs))

/** A stand-in for an installed @factoria-js package at `major`, shipping the codemods of later majors. */
function installPackage(dir: string, major: number): void {
  const root = join(dir, 'node_modules', '@factoria-js', 'http')
  mkdirSync(join(root, 'codemods'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@factoria-js/http', version: `${major}.0.0`, type: 'module', exports: './index.js', factoria: { codemods: './codemods/index.js' } }))
  // v1: serve(app, { port }); v2: serve(app, { listen: { port } }) and `timeout` became `requestTimeout`.
  writeFileSync(
    join(root, 'index.js'),
    major === 1
      ? 'export const serve = (app, options) => `v1 ${app} port=${options.port} timeout=${options.timeout}`\n'
      : "export const serve = (app, options) => { if ('port' in options) throw new Error('v2 has no port option'); return `v2 ${app} port=${options.listen.port} timeout=${options.requestTimeout}` }\n",
  )
  writeFileSync(
    join(root, 'codemods', 'index.js'),
    `export default [
  {
    name: 'http-2-listen-option',
    description: 'serve(app, { port }) → serve(app, { listen: { port } })',
    from: 1,
    transform: (source) => source.replace(/serve\\(([^,]+), \\{ port: ([^,}]+)/g, 'serve($1, { listen: { port: $2 }'),
  },
  {
    name: 'http-2-request-timeout',
    description: 'timeout → requestTimeout',
    from: 1,
    transform: (source) => (source.includes("from '@factoria-js/http'") ? source.replace(/\\btimeout:/g, 'requestTimeout:') : undefined),
  },
  { name: 'http-3-unrelated', description: 'a 2→3 change', from: 2, transform: (source) => source + '// touched by 3\\n' },
]
`,
  )
}

it('acceptance: a fixture app upgrades across one major version', async () => {
  const dir = makeProject('upgrade', {
    'package.json': JSON.stringify({ name: 'upgrade-app', version: '0.0.0', type: 'module', dependencies: { '@factoria-js/http': '^1.4.0' } }, null, 2),
    'factoria.config.ts': "export default { name: 'upgrade-app' }\n",
    'bin/server.ts': "import { serve } from '@factoria-js/http'\nconsole.log(serve('app', { port: 3000, timeout: 5000 }))\n",
    'app/untouched.ts': 'export const nothing = 1\n',
  })
  dirs.push(dir)
  installPackage(dir, 1)
  const before = readFileSync(join(dir, 'bin/server.ts'), 'utf8')
  assert.equal((await run(process.execPath, ['--no-warnings', 'bin/server.ts'], { cwd: dir })).stdout.trim(), 'v1 app port=3000 timeout=5000')

  // --dry-run plans and writes nothing.
  const dry = capture()
  assert.equal(await createKernel({ cwd: dir, stdout: dry, stderr: capture() }).run(['upgrade', '--to', '2.0.0', '--dry-run']), 0)
  assert.match(dry.output, /would change bin\/server\.ts \(http-2-listen-option, http-2-request-timeout\)/)
  assert.equal(readFileSync(join(dir, 'bin/server.ts'), 'utf8'), before)

  const stdout = capture()
  assert.equal(await createKernel({ cwd: dir, stdout, stderr: capture() }).run(['upgrade', '--to', '2.0.0']), 0)
  const after = readFileSync(join(dir, 'bin/server.ts'), 'utf8')
  assert.equal(after, "import { serve } from '@factoria-js/http'\nconsole.log(serve('app', { listen: { port: 3000 }, requestTimeout: 5000 }))\n")
  assert.doesNotMatch(after, /touched by 3/, 'only the 1→2 codemods ran')
  assert.equal(readFileSync(join(dir, 'app/untouched.ts'), 'utf8'), 'export const nothing = 1\n')
  assert.equal((JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies['@factoria-js/http'], '^2.0.0')

  // With v2 installed, the upgraded app runs.
  installPackage(dir, 2)
  assert.equal((await run(process.execPath, ['--no-warnings', 'bin/server.ts'], { cwd: dir })).stdout.trim(), 'v2 app port=3000 timeout=5000')

  // Running it again is a no-op: the app is already on 2.x.
  const again = capture()
  assert.equal(await createKernel({ cwd: dir, stdout: again, stderr: capture() }).run(['upgrade', '--to', '2.0.0']), 0)
  assert.match(again.output, /Nothing to upgrade/)
})
