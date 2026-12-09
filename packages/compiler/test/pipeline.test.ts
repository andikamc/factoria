import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readTextFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createTemplateEngine } from '@factoria-js/template'
import { compileProject, compileSource } from '../src/index.ts'
import type { BuildManifest, CompileProjectResult, ViewsManifest } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-compiler-'))
after(() => rmSync(root, { recursive: true, force: true }))

let counter = 0
function project(files: Record<string, string>): string {
  const dir = join(root, `project-${counter++}`)
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }
  return dir
}

const BASE_FILES: Record<string, string> = {
  'package.json': '{ "name": "app", "type": "module" }',
  'src/util.ts': 'export const greet = (name: string): string => `hi ${name}`\n',
  'src/main.ts': "import { greet } from './util.ts'\nexport const message: string = greet('world')\n",
  'resources/views/home.tpl.html': '<h1>Home</h1>',
  'resources/views/layouts.base.tpl.html': "<main>@yield('content')</main>",
  'resources/views/page.tpl.html': "@layout('layouts.base')@section('content')Body {{ who }}@endsection",
  'resources/views/frag.tpl.html': "<ul>@fragment('rows')@each(u in users)<li>{{ u }}</li>@endeach@endfragment</ul>",
  'resources/views/components/card.tpl.html': '<b>{{ title }}</b>',
  'resources/views/withcard.tpl.html': '<x-card title="A" />',
}

function outDirOf(dir: string): string {
  return join(dir, 'dist')
}

function readManifest(path: string): BuildManifest {
  return JSON.parse(readTextFileSync(path)) as BuildManifest
}

describe('compileSource', () => {
  it('strips types and rewrites relative .ts specifiers', () => {
    const out = compileSource("import { a } from './a.ts'\nconst x: number = 1\nexport default x\n")
    assert.match(out, /from '\.\/a\.js'/)
    assert.doesNotMatch(out, /: number/)
  })
})

describe('compileProject: full build', () => {
  const dir = project(BASE_FILES)
  let result: CompileProjectResult

  it('compiles modules and views into dist with manifests', async () => {
    result = await compileProject({ root: dir, outDir: outDirOf(dir), minify: false })
    assert.equal(result.manifest.version, 1)
    assert.ok(readdirSync(join(outDirOf(dir), 'views')).some((f) => /^v-.+\.mjs$/.test(f)))
    assert.ok(result.viewsManifestPath !== undefined)
    const viewsManifest = JSON.parse(readTextFileSync(result.viewsManifestPath)) as ViewsManifest
    assert.equal(viewsManifest.version, 1)
    assert.ok(viewsManifest.views.home !== undefined)
    assert.ok(viewsManifest.components.card !== undefined)
  })

  it('marks folded static views as staticOnly and keeps dynamic ones non-static', () => {
    const viewsManifest = JSON.parse(readTextFileSync(result.viewsManifestPath!)) as ViewsManifest
    assert.equal(viewsManifest.views.home!.staticOnly, true)
    assert.equal(viewsManifest.views.page!.staticOnly, false)
    assert.equal(result.manifest.views?.staticCount, Object.values(viewsManifest.views).filter((v) => v.staticOnly).length + Object.values(viewsManifest.components).filter((v) => v.staticOnly).length)
  })

  it('writes the module manifest with rewritten specifiers in the output', () => {
    const manifest = readManifest(result.manifestPath)
    assert.ok(manifest.modules['src/main.ts'] !== undefined)
    assert.match(readTextFileSync(join(outDirOf(dir), 'src', 'main.js')), /from '\.\/util\.js'/)
  })

  it('AOT-precompiled views render with no viewsDir read and no cacheDir write', async () => {
    const engine = createTemplateEngine({ viewsDir: '/nonexistent', cacheDir: '/nonexistent', manifestPath: result.viewsManifestPath })
    assert.equal(await engine.render('home', {}), '<h1>Home</h1>')
    assert.equal(await engine.render('page', { who: 'x' }), '<main>Body x</main>')
    assert.equal(await engine.render('withcard', {}), '<b>A</b>')
    assert.equal(await engine.renderFragment('frag', 'rows', { users: ['a', 'b'] }), '<li>a</li><li>b</li>')
  })
})

describe('compileProject: incremental cache', () => {
  it('second build reuses every module and view; editing one file recompiles only that file', async () => {
    const dir = project(BASE_FILES)
    const options = { root: dir, outDir: outDirOf(dir), minify: false }
    const first = await compileProject(options)
    assert.equal(first.manifest.stats.compiledModules, first.manifest.stats.totalModules)

    const second = await compileProject(options)
    assert.equal(second.manifest.stats.cachedModules, second.manifest.stats.totalModules)
    assert.equal(second.manifest.stats.compiledModules, 0)
    assert.equal(second.manifest.stats.cachedViews, second.manifest.stats.totalViews)
    assert.equal(second.manifest.stats.compiledViews, 0)

    writeFileSync(join(dir, 'src/util.ts'), 'export const greet = (name: string): string => `yo ${name}`\n')
    const third = await compileProject(options)
    assert.equal(third.manifest.stats.compiledModules, 1)
    assert.equal(third.manifest.stats.cachedModules, third.manifest.stats.totalModules - 1)
  })
})

describe('compileProject: source maps and sourcesContent', () => {
  // A fake minifier that returns a map with source text, the way esbuild does when asked for it.
  const minifier = {
    id: 'fake-map',
    async minify(code: string, sourcefile: string, sourcemap: boolean) {
      const map = sourcemap ? JSON.stringify({ version: 3, sources: [sourcefile], sourcesContent: ['original ts text'], names: [], mappings: 'AAAA' }) : ''
      return { code, map }
    },
  }

  it('omits sourcesContent by default and keeps sources and mappings', async () => {
    const dir = project(BASE_FILES)
    const result = await compileProject({ root: dir, outDir: outDirOf(dir), minify: true, sourcemap: true, minifier })
    const map = JSON.parse(readTextFileSync(join(outDirOf(dir), 'src', 'main.js.map'))) as Record<string, unknown>
    assert.equal('sourcesContent' in map, false)
    assert.deepEqual(map.sources, ['../../src/main.ts'])
    assert.equal(map.mappings, 'AAAA')
    assert.equal(result.manifest.sourcesContent, false)
  })

  it('a cached map with source is never reused for a build without it, and the reverse', async () => {
    const dir = project(BASE_FILES)
    const withContent = { root: dir, outDir: outDirOf(dir), minify: true, sourcemap: true, sourcesContent: true, minifier }
    const without = { root: dir, outDir: outDirOf(dir), minify: true, sourcemap: true, minifier }
    await compileProject(withContent)
    assert.ok(JSON.parse(readTextFileSync(join(outDirOf(dir), 'src', 'main.js.map'))).sourcesContent !== undefined)

    const second = await compileProject(without)
    assert.equal(second.manifest.stats.cachedModules, 0, 'the option change invalidates the cache')
    assert.equal('sourcesContent' in JSON.parse(readTextFileSync(join(outDirOf(dir), 'src', 'main.js.map'))), false)

    const third = await compileProject(withContent)
    assert.equal(third.manifest.stats.cachedModules, 0)
    assert.equal(JSON.parse(readTextFileSync(join(outDirOf(dir), 'src', 'main.js.map'))).sourcesContent[0], 'original ts text')
  })
})

describe('compileProject: import check on cache hit', () => {
  it('deleting a target of an unchanged cached import fails with FCT_E098 and keeps the previous dist', async () => {
    const dir = project(BASE_FILES)
    const options = { root: dir, outDir: outDirOf(dir), minify: false }
    await compileProject(options)
    const previous = readTextFileSync(join(outDirOf(dir), 'src', 'main.js'))

    rmSync(join(dir, 'src', 'util.ts'))
    await assert.rejects(compileProject(options), { code: 'FCT_E098' })
    assert.equal(readTextFileSync(join(outDirOf(dir), 'src', 'main.js')), previous)
  })
})

describe('compileProject: broken view reference', () => {
  it('@layout of a missing layout fails with FCT_E098 and keeps the previous dist', async () => {
    const dir = project(BASE_FILES)
    const options = { root: dir, outDir: outDirOf(dir), minify: false }
    await compileProject(options)
    const previous = readTextFileSync(join(outDirOf(dir), 'views', 'manifest.json'))

    writeFileSync(join(dir, 'resources/views/page.tpl.html'), "@layout('missing')@section('content')x@endsection")
    await assert.rejects(compileProject(options), { code: 'FCT_E098' })
    assert.equal(readTextFileSync(join(outDirOf(dir), 'views', 'manifest.json')), previous)
  })
})
