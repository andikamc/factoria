import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { template } from '@factoria-js/template'
import { createTestApp } from '@factoria-js/testing'
import { view } from '@factoria-js/view'
import { IMMUTABLE_CACHE_CONTROL, createVite, vite } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-vite-'))
const publicDir = join(root, 'public')
const manifestFile = join(publicDir, 'build', '.vite', 'manifest.json')

const manifest = {
  'resources/app.ts': {
    file: 'assets/app-4ed993c7.js',
    src: 'resources/app.ts',
    isEntry: true,
    css: ['assets/app-1a2b3c4d.css'],
    imports: ['_vendor-5e6f7a8b.js'],
  },
  '_vendor-5e6f7a8b.js': { file: 'assets/vendor-5e6f7a8b.js', css: ['assets/vendor-9c8d7e6f.css'], imports: ['_shared-0f1e2d3c.js'] },
  '_shared-0f1e2d3c.js': { file: 'assets/shared-0f1e2d3c.js' },
  'resources/theme.css': { file: 'assets/theme-77aa88bb.css', src: 'resources/theme.css', isEntry: true },
}

before(() => {
  mkdirSync(join(publicDir, 'build', '.vite'), { recursive: true })
  mkdirSync(join(publicDir, 'build', 'assets'), { recursive: true })
  writeFileSync(manifestFile, JSON.stringify(manifest))
  writeFileSync(join(publicDir, 'build', 'assets', 'app-4ed993c7.js'), 'console.log("app")')
  writeFileSync(join(publicDir, 'build', 'assets', 'app-1a2b3c4d.css'), 'body{color:red}')
  writeFileSync(join(root, 'secret.txt'), 'secret')
  mkdirSync(join(root, 'resources', 'views'), { recursive: true })
  writeFileSync(join(root, 'resources', 'views', 'page.tpl.html'), '<html><head>@vite("resources/app.ts")</head><body>hi</body></html>')
  writeFileSync(join(root, 'resources', 'views', 'unknown.tpl.html'), '@vite("resources/missing.ts")')
})
after(() => rmSync(root, { recursive: true, force: true }))

const options = (local: boolean, devServerUrl?: string) => ({
  local,
  devServerUrl,
  hotFile: join(publicDir, 'hot'),
  manifestFile,
  base: '/build/',
})

describe('tags', () => {
  it('dev: the Vite client and the entry come from the dev server', async () => {
    const tags = await createVite(options(true, 'http://localhost:5173/')).tags(['resources/app.ts'])
    assert.equal(tags, '<script type="module" src="http://localhost:5173/@vite/client"></script>\n<script type="module" src="http://localhost:5173/resources/app.ts"></script>')
  })

  it('dev: a public/hot file names the dev server', async () => {
    writeFileSync(join(publicDir, 'hot'), 'http://localhost:5199\n')
    try {
      const tags = await createVite(options(true)).tags(['resources/app.ts'])
      assert.match(tags, /src="http:\/\/localhost:5199\/@vite\/client"/)
    } finally {
      rmSync(join(publicDir, 'hot'))
    }
  })

  it('production ignores a dev server URL', async () => {
    const tags = await createVite(options(false, 'http://localhost:5173')).tags(['resources/app.ts'])
    assert.doesNotMatch(tags, /localhost/)
  })

  it('production: hashed script, stylesheets and modulepreload for imports', async () => {
    const tags = await createVite(options(false)).tags(['resources/app.ts'])
    assert.equal(
      tags,
      [
        '<link rel="stylesheet" href="/build/assets/app-1a2b3c4d.css">',
        '<link rel="stylesheet" href="/build/assets/vendor-9c8d7e6f.css">',
        '<script type="module" src="/build/assets/app-4ed993c7.js"></script>',
        '<link rel="modulepreload" href="/build/assets/vendor-5e6f7a8b.js">',
        '<link rel="modulepreload" href="/build/assets/shared-0f1e2d3c.js">',
      ].join('\n'),
    )
  })

  it('production: a CSS entry becomes a stylesheet', async () => {
    assert.equal(await createVite(options(false)).tags(['resources/theme.css']), '<link rel="stylesheet" href="/build/assets/theme-77aa88bb.css">')
  })

  it('an entry missing from the manifest is FCT_E110', async () => {
    await assert.rejects(createVite(options(false)).tags(['resources/nope.ts']), { code: 'FCT_E110' })
    await assert.rejects(createVite(options(false)).tags(['constructor']), { code: 'FCT_E110' })
  })

  it('a missing manifest is FCT_E110', async () => {
    await assert.rejects(createVite({ ...options(false), manifestFile: join(root, 'none.json') }).tags(['resources/app.ts']), { code: 'FCT_E110' })
  })

  it('version is a stable hash of the manifest, empty in dev', async () => {
    const version = await createVite(options(false)).version()
    assert.match(version, /^[0-9a-f]{16}$/)
    assert.equal(await createVite(options(false)).version(), version)
    assert.equal(await createVite(options(true, 'http://localhost:5173')).version(), '')
  })
})

const nonceContext = (nonce: string) => ({ http: { state: { cspNonce: nonce } } as never })
const sha384 = (file: Buffer) => `sha384-${createHash('sha384').update(file).digest('base64')}`

describe('nonce and integrity', () => {
  const appScript = readFileSync(join(publicDir, 'build', 'assets', 'app-4ed993c7.js'))

  it('the request nonce goes on every production tag', async () => {
    const tags = await createVite(options(false)).tags(['resources/app.ts'], nonceContext('n1'))
    assert.equal(tags.split('\n').length, 5)
    for (const line of tags.split('\n')) assert.match(line, / nonce="n1"/)
  })

  it('the request nonce goes on dev tags too', async () => {
    const tags = await createVite(options(true, 'http://localhost:5173')).tags(['resources/app.ts'], nonceContext('n2'))
    assert.equal(tags.split('\n').length, 2)
    for (const line of tags.split('\n')) assert.match(line, / nonce="n2"/)
  })

  it('no nonce attribute without a nonce, or with an empty one', async () => {
    assert.doesNotMatch(await createVite(options(false)).tags(['resources/app.ts']), /nonce=/)
    assert.doesNotMatch(await createVite(options(false)).tags(['resources/app.ts'], nonceContext('')), /nonce=/)
  })

  it('integrity is off by default', async () => {
    assert.doesNotMatch(await createVite({ ...options(false), outDir: join(publicDir, 'build') }).tags(['resources/app.ts']), /integrity=|crossorigin=/)
  })

  it('integrity: sha384 of the built file, with crossorigin, on production tags', async () => {
    for (const file of ['vendor-9c8d7e6f.css', 'vendor-5e6f7a8b.js', 'shared-0f1e2d3c.js']) writeFileSync(join(publicDir, 'build', 'assets', file), `/* ${file} */`)
    const tags = await createVite({ ...options(false), outDir: join(publicDir, 'build'), integrity: true }).tags(['resources/app.ts'])
    const script = tags.split('\n').find((line) => line.includes('app-4ed993c7.js'))!
    assert.ok(script.includes(`integrity="${sha384(appScript)}" crossorigin="anonymous"`), script)
    assert.equal(tags.split('\n').filter((line) => /integrity="sha384-/.test(line)).length, 5)
  })

  it('integrity is never added to dev tags', async () => {
    const tags = await createVite({ ...options(true, 'http://localhost:5173'), outDir: join(publicDir, 'build'), integrity: true }).tags(['resources/app.ts'])
    assert.doesNotMatch(tags, /integrity=/)
  })

  it('integrity with a missing built file is FCT_E110', async () => {
    await assert.rejects(
      createVite({ ...options(false), manifestFile, outDir: join(root, 'nowhere'), integrity: true }).tags(['resources/app.ts']),
      { code: 'FCT_E110' },
    )
  })
})

describe('production page and assets', () => {
  it('a page loads hashed assets with immutable caching', async () => {
    await using test = await createTestApp({
      rootDir: root,
      environment: 'production',
      plugins: [http(), view(), template({ cacheDir: join(root, 'storage', 'views') }), vite()],
      routes: (router) => {
        router.get('/', (ctx) => ctx.view.render('page'))
        router.get('/unknown', (ctx) => ctx.view.render('unknown'))
      },
    })
    const page = await test.http.get('/')
    page.assertStatus(200)
    const urls = [...page.text.matchAll(/(?:src|href)="(\/build\/[^"]+)"/g)].map((match) => match[1]!)
    assert.ok(urls.includes('/build/assets/app-4ed993c7.js'))
    assert.ok(urls.includes('/build/assets/app-1a2b3c4d.css'))

    const script = await test.http.get('/build/assets/app-4ed993c7.js')
    script.assertStatus(200)
    assert.equal(script.text, 'console.log("app")')
    assert.equal(script.headers.get('cache-control'), IMMUTABLE_CACHE_CONTROL)
    assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/)

    const css = await test.http.get('/build/assets/app-1a2b3c4d.css')
    css.assertStatus(200)
    assert.equal(css.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    assert.match(css.headers.get('content-type') ?? '', /^text\/css/)

    ;(await test.http.get('/build/assets/missing.js')).assertStatus(404)
    ;(await test.http.get('/unknown')).assertProblem(500, 'FCT_E110')
  })

  it('does not serve files outside the assets folder', async () => {
    await using test = await createTestApp({
      rootDir: root,
      environment: 'production',
      plugins: [http(), view(), template(), vite()],
    })
    for (const path of ['/build/assets/../../../secret.txt', '/build/assets/%2e%2e/%2e%2e/%2e%2e/secret.txt', '/build/assets/..%2f..%2f..%2fsecret.txt', '/build/.vite/manifest.json']) {
      const response = await test.http.get(path)
      assert.notEqual(response.status, 200, path)
      assert.doesNotMatch(response.text, /secret$/, path)
    }
  })

  it('local with a dev server URL renders dev tags', async () => {
    await using test = await createTestApp({
      rootDir: root,
      environment: 'local',
      plugins: [http(), view(), template(), vite({ devServerUrl: 'http://localhost:5173' })],
      routes: (router) => router.get('/', (ctx) => ctx.view.render('page')),
    })
    const page = await test.http.get('/')
    assert.match(page.text, /<script type="module" src="http:\/\/localhost:5173\/@vite\/client"><\/script>/)
    assert.match(page.text, /src="http:\/\/localhost:5173\/resources\/app\.ts"/)
  })
})
