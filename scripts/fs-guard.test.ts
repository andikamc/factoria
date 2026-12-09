import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { findFsImports, scan, scopes } from './fs-guard.ts'

const repo = resolve(import.meta.dirname, '..')
const fixture = mkdtempSync(join(tmpdir(), 'fs-guard-'))

function write(path: string, text: string): void {
  mkdirSync(join(fixture, path, '..'), { recursive: true })
  writeFileSync(join(fixture, path), text)
}

before(() => {
  write('packages/pass/src/ok.ts', "import { readFile } from '@factoria-js/support/fs/promises'\nexport const x = readFile\n")
  write('packages/fail/src/bad.ts', "import fs from 'node:fs'\nexport { readFile } from 'node:fs/promises'\nconst late = await import('fs')\nconst old = require('fs/promises')\n")
  write('packages/fail/test/bad.test.ts', "import 'node:fs'\n")
  write('scripts/tool.mjs', "export * from 'fs'\n")
  write('packages/tpl/src/gen.ts', 'const code = `\nimport { readFile } from "node:fs"\nconst x = require(\'node:fs\')\n`\nexport { code }\n')
  write('packages/tpl/src/nested.ts', 'const code = `outer ${`inner ${1}`} import "node:fs"`\nexport { code }\n')
  write('packages/support/src/impl.ts', "import { readFileSync } from 'node:fs'\nexport { readFileSync }\n")
  write('packages/allowed/src/ci.ts', "import fs from 'node:fs'\nexport { fs }\n")
  write('packages/fail/src/dist.ts', "import fs from 'node:fs'\n")
  write('packages/fail/dist/out.js', "import fs from 'node:fs'\n")
  write('packages/fail/node_modules/x/index.js', "import fs from 'node:fs'\n")
})

after(() => rmSync(fixture, { recursive: true, force: true }))

describe('fs guard: statement scanning', () => {
  it('finds import, export-from, dynamic import and require of each banned specifier', () => {
    const hits = findFsImports(
      "import fs from 'node:fs'\nexport { readFile } from 'node:fs/promises'\nconst a = await import('fs')\nconst b = require('fs/promises')\nimport 'fs'\nexport * from 'fs'\n",
    )
    assert.deepEqual(
      hits.map((hit) => [hit.specifier, hit.line]),
      [
        ['node:fs', 1],
        ['node:fs/promises', 2],
        ['fs', 3],
        ['fs/promises', 4],
        ['fs', 5],
        ['fs', 6],
      ],
    )
  })

  it('ignores template-string contents, including nested templates', () => {
    const hits = findFsImports('const code = `\nimport { readFile } from "node:fs"\nconst x = require(\'node:fs\')\n`\n')
    assert.deepEqual(hits, [])
    assert.deepEqual(findFsImports('const c = `outer ${`inner ${1}`} import "node:fs"`\n'), [])
  })

  it('ignores comments and allowed specifiers', () => {
    assert.deepEqual(findFsImports("// import fs from 'node:fs'\n/* require('fs') */\n"), [])
    assert.deepEqual(findFsImports("import { readFile } from '@factoria-js/support/fs/promises'\nimport path from 'node:path'\n"), [])
  })

  it('a template expression that imports is still a statement', () => {
    const hits = findFsImports('const v = `${require("node:fs")}`\n')
    assert.deepEqual(hits.map((hit) => hit.specifier), ['node:fs'])
  })
})

describe('fs guard: scanning a tree', () => {
  it('reports each direct import in a failing file, and passes a clean tree', () => {
    const findings = scan(fixture, [join(fixture, 'packages', 'fail'), join(fixture, 'scripts')])
    const list = findings.map((finding) => `${finding.file}:${finding.line} ${finding.specifier}`).toSorted()
    assert.deepEqual(list, [
      'packages/fail/src/bad.ts:1 node:fs',
      'packages/fail/src/bad.ts:2 node:fs/promises',
      'packages/fail/src/bad.ts:3 fs',
      'packages/fail/src/bad.ts:4 fs/promises',
      'packages/fail/src/dist.ts:1 node:fs',
      'packages/fail/test/bad.test.ts:1 node:fs',
      'scripts/tool.mjs:1 fs',
    ])
    const clean = scan(fixture, [join(fixture, 'packages', 'pass'), join(fixture, 'packages', 'tpl')])
    assert.deepEqual(clean, [])
  })

  it('skips packages/support/src, dist and node_modules', () => {
    const findings = scan(fixture, [join(fixture, 'packages', 'support'), join(fixture, 'packages', 'fail')])
    assert.ok(!findings.some((finding) => finding.file.startsWith('packages/support/src/')))
    assert.ok(!findings.some((finding) => finding.file.includes('/dist/') || finding.file.includes('/node_modules/')))
    assert.ok(findings.some((finding) => finding.file === 'packages/fail/src/dist.ts'))
  })

  it('every ALLOW_LIST entry has a reason and names a file that exists', async () => {
    const { ALLOW_LIST } = await import('./fs-guard.ts')
    for (const [file, reason] of Object.entries(ALLOW_LIST)) {
      assert.ok(reason.trim().length > 0, `${file} needs a reason`)
      assert.ok(existsSync(join(repo, file)), `${file} is allow-listed but does not exist`)
    }
  })

  it('a file outside ALLOW_LIST is still reported', () => {
    const findings = scan(fixture, [join(fixture, 'packages', 'allowed')])
    assert.ok(findings.some((finding) => finding.file === 'packages/allowed/src/ci.ts'))
  })

  it('covers packages/*/src, packages/*/test and scripts, by default', () => {
    const dirs = scopes(fixture)
    assert.ok(dirs.some((dir) => dir.endsWith(join('packages', 'pass', 'src'))))
    assert.ok(dirs.some((dir) => dir.endsWith(join('packages', 'fail', 'test'))))
    assert.ok(dirs.some((dir) => dir.endsWith('scripts')))
  })
})

describe('fs guard: the repository', () => {
  it('scans the real repo without crashing and reports a count', () => {
    const findings = scan(repo)
    assert.ok(Array.isArray(findings))
  })
})
