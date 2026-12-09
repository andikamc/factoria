import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { checkRelativeImports, rewriteRelativeSpecifiers, scanModuleSpecifiers } from '../src/lexer.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-lexer-'))
after(() => rmSync(root, { recursive: true, force: true }))

function specifiers(source: string): string[] {
  return scanModuleSpecifiers(source).map((m) => m.specifier)
}

describe('scanModuleSpecifiers', () => {
  it('finds static imports, exports and side-effect imports', () => {
    const source = [
      "import { a } from './a.ts';",
      "import b from './b.ts';",
      "import type { T } from './types.ts';",
      "import './side.ts';",
      "export { c } from './c.ts';",
      "export * from './star.ts';",
    ].join('\n')
    assert.deepEqual(specifiers(source), ['./a.ts', './b.ts', './types.ts', './side.ts', './c.ts', './star.ts'])
  })

  it('reports the import, export and dynamic kinds', () => {
    const source = "import x from './x.ts';\nexport * from './y.ts';\nconst m = await import('./dyn.ts')"
    assert.deepEqual(
      scanModuleSpecifiers(source).map((m) => m.kind),
      ['import', 'export', 'dynamic'],
    )
  })

  it('finds a dynamic import with the module specifier', () => {
    assert.deepEqual(specifiers("const m = await import('./dyn.ts')"), ['./dyn.ts'])
  })

  it('ignores imports inside line and block comments', () => {
    const source = "// import './a.ts'\n/* from './b.ts' */\nconst x = 1"
    assert.deepEqual(specifiers(source), [])
  })

  it('ignores an import written inside a normal string', () => {
    assert.deepEqual(specifiers("const s = \"import './a.ts'\""), [])
  })

  it('finds an import inside a template substitution but not in template text', () => {
    const source = "const s = `import './fake.ts'`\nconst t = `${import('./real.ts')}`"
    assert.deepEqual(specifiers(source), ['./real.ts'])
  })

  it('ignores a from clause inside a regex literal', () => {
    assert.deepEqual(specifiers("const r = /from './fake.ts'/"), [])
  })

  it('reads a regex after return and treats a / after an identifier as division', () => {
    const regex = "function f() { return /\\/a.ts/ }\nimport './real.ts';"
    assert.deepEqual(specifiers(regex), ['./real.ts'])

    const division = "const q = a / b;\nimport './after.ts';"
    assert.deepEqual(specifiers(division), ['./after.ts'])
  })

  it('does not treat a property access named import as the keyword', () => {
    assert.deepEqual(specifiers("obj.import('./not-dynamic.ts')"), [])
  })

  it('reports a bare package specifier without a relative prefix', () => {
    assert.deepEqual(specifiers("import pkg from 'pkg/file.ts'"), ['pkg/file.ts'])
  })

  it('reports the 1-based line and column of the specifier', () => {
    const [mod] = scanModuleSpecifiers("const a = 1;\nimport x from './x.ts';")
    assert.equal(mod?.line, 2)
    assert.equal(mod?.column, 16)
    assert.equal(mod?.quote, "'")
  })
})

describe('rewriteRelativeSpecifiers', () => {
  it('rewrites .ts to .js and .mts to .mjs in import, export and dynamic positions', () => {
    const source = [
      "import { a } from './a.ts';",
      "export * from './b.mts';",
      "const m = await import('./dyn.ts');",
      "import './side.ts';",
    ].join('\n')
    assert.equal(
      rewriteRelativeSpecifiers(source),
      [
        "import { a } from './a.js';",
        "export * from './b.mjs';",
        "const m = await import('./dyn.js');",
        "import './side.js';",
      ].join('\n'),
    )
  })

  it('leaves comments, strings, regex and property access untouched', () => {
    const source = [
      "// import './a.ts'",
      "const s = \"import './b.ts'\"",
      "const r = /from '.\\/c.ts'/",
      "obj.import('./d.ts')",
    ].join('\n')
    assert.equal(rewriteRelativeSpecifiers(source), source)
  })

  it('rewrites a template substitution import but not the template text', () => {
    const source = "const t = `import './fake.ts' ${import('./real.ts')}`"
    assert.equal(rewriteRelativeSpecifiers(source), "const t = `import './fake.ts' ${import('./real.js')}`")
  })

  it('does not rewrite a bare package specifier', () => {
    const source = "import pkg from 'pkg/file.ts'"
    assert.equal(rewriteRelativeSpecifiers(source), source)
  })
})

describe('checkRelativeImports', () => {
  it('reports a missing target with its exact line, column and snippet', () => {
    const file = 'src/main.ts'
    const source = "const a = 1;\nimport { gone } from './missing.ts';\n"
    const [diagnostic] = checkRelativeImports(source, file, root, new Set())
    assert.ok(diagnostic)
    assert.equal(diagnostic.code, 'FCT_E098')
    assert.equal(diagnostic.file, file)
    assert.equal(diagnostic.line, 2)
    assert.equal(diagnostic.column, 23)
    assert.equal(diagnostic.message, 'Cannot find the module "./missing.ts"')
    assert.equal(diagnostic.snippet, "    2 | import { gone } from './missing.ts';\n      |                       ^")
  })

  it('accepts a target listed in the existing file set, with .ts and .js-to-.ts mapping', () => {
    const file = 'src/main.ts'
    const source = "import './helper.ts'\nimport './util.js'\n"
    const existing = new Set(['src/helper.ts', 'src/util.ts'])
    assert.deepEqual(checkRelativeImports(source, file, root, existing), [])
  })

  it('accepts a target that exists on disk under root', () => {
    mkdirSync(join(root, 'disk'), { recursive: true })
    writeFileSync(join(root, 'disk', 'present.ts'), 'export {}\n')
    const source = "import './present.ts'\n"
    assert.deepEqual(checkRelativeImports(source, 'disk/main.ts', root, new Set()), [])
  })

  it('returns no diagnostics for a source with no relative imports', () => {
    assert.deepEqual(checkRelativeImports("import pkg from 'pkg'\n", 'src/main.ts', root, new Set()), [])
  })
})
