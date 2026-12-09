import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { compileTemplateAst, createTemplateEngine, parseTemplate } from '../src/index.ts'
import type { CompiledViewEntry, ViewsManifest } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-aot-'))
after(() => rmSync(root, { recursive: true, force: true }))

function entry(name: string, kind: 'view' | 'component', file: string, source: string, staticOnly: boolean): CompiledViewEntry {
  return { name, kind, source, file, hash: 'test', layout: null, staticOnly, fragments: [] }
}

/** A dist dir with compiled modules and a manifest, and no viewsDir at all. */
function buildDist(name: string, views: Record<string, string>, components: Record<string, string> = {}): { dist: string; manifest: string } {
  const dist = join(root, name, 'dist', 'views')
  mkdirSync(dist, { recursive: true })
  const compiled = (sources: Record<string, string>, kind: 'view' | 'component') =>
    Object.fromEntries(
      Object.entries(sources).map(([key, source]) => {
        const file = `${kind}-${key}.mjs`
        const code = compileTemplateAst(parseTemplate(source), file)
        writeFileSync(join(dist, file), code)
        return [key, entry(key, kind, file, source, /export const staticOnly = true/.test(code))]
      }),
    )
  const manifest: ViewsManifest = {
    version: 1,
    compilerVersion: '3',
    generatedAt: '2026-12-06T00:00:00.000Z',
    views: compiled(views, 'view'),
    components: compiled(components, 'component'),
  }
  const path = join(dist, 'manifest.json')
  writeFileSync(path, JSON.stringify(manifest))
  return { dist, manifest: path }
}

describe('compileTemplateAst static fast path', () => {
  it('a text-only template emits staticOnly = true and renders the exact HTML', async () => {
    const code = compileTemplateAst(parseTemplate('<p>Hello</p>'), 'hello.tpl.html')
    assert.match(code, /export const staticOnly = true;/)
    assert.match(code, /export default async function render\(\) \{ return STATIC; \}/)
    const dir = mkdtempSync(join(root, 'static-'))
    const file = join(dir, 'hello.mjs')
    writeFileSync(file, code)
    const mod = (await import(file)) as { default: () => Promise<string>; staticOnly: boolean; layout: unknown; fragments: object }
    assert.equal(mod.staticOnly, true)
    assert.equal(mod.layout, null)
    assert.deepEqual(mod.fragments, {})
    assert.equal(await mod.default(), '<p>Hello</p>')
  })

  it('an empty template is static too', () => {
    assert.match(compileTemplateAst(parseTemplate(''), 'empty.tpl.html'), /export const staticOnly = true;/)
  })

  it('a template with output, a layout or a fragment is not static', () => {
    assert.match(compileTemplateAst(parseTemplate('{{ a }}'), 'a.tpl.html'), /export const staticOnly = false;/)
    assert.match(compileTemplateAst(parseTemplate("@layout('base')x"), 'b.tpl.html'), /export const staticOnly = false;/)
    assert.match(compileTemplateAst(parseTemplate("@fragment('f')x@endfragment"), 'c.tpl.html'), /export const staticOnly = false;/)
  })

  it('staticOnly: false forces the standard render module', () => {
    const code = compileTemplateAst(parseTemplate('<p>Hi</p>'), 'hi.tpl.html', { staticOnly: false })
    assert.match(code, /export const staticOnly = false;/)
    assert.match(code, /export default async function render\(d, r, s, x\)/)
  })
})

describe('createTemplateEngine with manifestPath', () => {
  const dist = buildDist(
    'prod',
    {
      home: '<h1>Home</h1>',
      'layouts.base': '<main>@yield(\'content\')</main>',
      page: "@layout('layouts.base')@section('content')Body {{ who }}@endsection",
      frag: "<ul>@fragment('rows')@each(u in users)<li>{{ u }}</li>@endeach@endfragment</ul>",
      withcard: '<x-card title="A" />',
    },
    { card: '<b>{{ title }}</b>' },
  )
  // A viewsDir that does not exist and a cacheDir under a path that cannot be created: any read or write would fail.
  const noViews = join(root, 'missing-views')
  const badCache = join(root, 'file-not-dir', 'cache')
  writeFileSync(join(root, 'file-not-dir'), 'x')

  const prod = () => createTemplateEngine({ viewsDir: noViews, cacheDir: badCache, watch: false, manifestPath: dist.manifest })

  it('renders views, layouts, components and fragments without reading viewsDir or writing cacheDir', async () => {
    const tpl = prod()
    assert.equal(await tpl.render('home', {}), '<h1>Home</h1>')
    assert.equal(await tpl.renderFragment('frag', 'rows', { users: ['a', 'b'] }), '<li>a</li><li>b</li>')
    assert.equal(await tpl.render('frag', { users: [] }), '<ul></ul>')
  })

  it('a layout from the manifest wraps a view, and a component from the manifest renders in a view', async () => {
    assert.equal(await prod().render('page', { who: 'x' }), '<main>Body x</main>')
    assert.equal(await prod().render('withcard', {}), '<b>A</b>')
  })

  it('a name missing from the manifest throws FCT_E109', async () => {
    await assert.rejects(prod().render('nope', {}), { code: 'FCT_E109' })
    await assert.rejects(prod().render('constructor', {}), { code: 'FCT_E109' })
  })

  it('an invalid manifest throws FCT_E109', async () => {
    const bad = join(root, 'bad.json')
    writeFileSync(bad, '{ not json')
    await assert.rejects(createTemplateEngine({ viewsDir: noViews, cacheDir: badCache, manifestPath: bad }).render('x', {}), { code: 'FCT_E109' })
    const wrongVersion = join(root, 'v2.json')
    writeFileSync(wrongVersion, JSON.stringify({ version: 2, views: {}, components: {} }))
    await assert.rejects(createTemplateEngine({ viewsDir: noViews, cacheDir: badCache, manifestPath: wrongVersion }).render('x', {}), { code: 'FCT_E109' })
  })

  it('a manifest entry that points outside the manifest directory throws FCT_E109', async () => {
    const escape = join(root, 'escape', 'dist', 'views')
    mkdirSync(escape, { recursive: true })
    const path = join(escape, 'manifest.json')
    writeFileSync(path, JSON.stringify({ version: 1, compilerVersion: '3', generatedAt: '', views: { evil: entry('evil', 'view', '../../../outside.mjs', '', false) }, components: {} }))
    await assert.rejects(createTemplateEngine({ viewsDir: noViews, cacheDir: badCache, manifestPath: path }).render('evil', {}), { code: 'FCT_E109' })
  })

  it('watch mode ignores manifestPath and reads the live viewsDir', async () => {
    const views = join(root, 'live-views')
    mkdirSync(views, { recursive: true })
    writeFileSync(join(views, 'live.tpl.html'), 'live {{ v }}')
    const cache = join(root, 'live-cache')
    const tpl = createTemplateEngine({ viewsDir: views, cacheDir: cache, watch: true, manifestPath: dist.manifest })
    assert.equal(await tpl.render('live', { v: 1 }), 'live 1')
    // 'home' exists only in the manifest, so a successful render would prove the manifest was used.
    await assert.rejects(tpl.render('home', {}), { code: 'FCT_E109' })
  })

  it('a missing manifest file falls back to viewsDir and cacheDir', async () => {
    const views = join(root, 'fallback-views')
    mkdirSync(views, { recursive: true })
    writeFileSync(join(views, 'fb.tpl.html'), 'fallback {{ v }}')
    const cache = join(root, 'fallback-cache')
    const tpl = createTemplateEngine({ viewsDir: views, cacheDir: cache, watch: false, manifestPath: join(root, 'absent', 'manifest.json') })
    assert.equal(await tpl.render('fb', { v: 2 }), 'fallback 2')
    assert.ok(readdirSync(cache).some((f) => f.endsWith('.mjs')))
  })
})
