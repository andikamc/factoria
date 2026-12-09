/**
 * `examples/web` and `examples/api` are the projects `fct new` writes for each kit, committed so the layout of a
 * Factoria app is visible without running anything. This test regenerates them in a temp folder and fails when
 * they differ, so the examples can never drift from the generator.
 *
 * To refresh them after changing a starter kit:
 *   rm -rf examples/web && node packages/console/src/bin/fct.ts new web-starter --dir examples/web
 *   rm -rf examples/api && node packages/console/src/bin/fct.ts new api-starter --api --dir examples/api
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { it } from 'node:test'
import { createKernel } from '../packages/console/src/kernel.ts'

const root = join(import.meta.dirname, '..')

function filesOf(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name)
      if (statSync(path).isDirectory()) walk(path)
      else out.set(relative(dir, path).split('\\').join('/'), readFileSync(path, 'utf8'))
    }
  }
  walk(dir)
  return out
}

for (const [kit, name, argv] of [['web', 'web-starter', []], ['api', 'api-starter', ['--api']]] as const) {
  const example = join(root, 'examples', kit)
  it(`examples/${kit} is exactly what \`fct new ${name}${argv.length > 0 ? ' ' + argv.join(' ') : ''}\` generates`, async () => {
    const parent = mkdtempSync(join(tmpdir(), 'fct-example-'))
    try {
      const sink = { write: () => true }
      const code = await createKernel({ cwd: parent, stdout: sink, stderr: sink }).run(['new', name, ...argv, '--dir', kit])
      assert.equal(code, 0)
      const expected = filesOf(join(parent, kit))
      const actual = filesOf(example)
      assert.deepEqual([...actual.keys()].toSorted(), [...expected.keys()].toSorted(), 'same files (see the refresh commands at the top of this test)')
      for (const [file, content] of expected) assert.equal(actual.get(file), content, `${file} differs from the generator`)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it(`examples/${kit} ships no real env file or secret`, () => {
    const files = filesOf(example)
    for (const file of files.keys()) assert.ok(!/(^|\/)\.env($|\.(?!example$))/.test(file), `${file} must not be committed`)
    const env = files.get('.env.example') ?? ''
    for (const line of env.split('\n').filter((entry) => /^[A-Z][A-Z0-9_]*=/.test(entry))) {
      const value = line.slice(line.indexOf('=') + 1)
      assert.ok(value === '' || /REPLACE|example\.com|^(local|sqlite|storage\/app\.db|\d+)$/.test(value), `${line} must be a placeholder`)
    }
  })
}
