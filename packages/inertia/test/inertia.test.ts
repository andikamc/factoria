import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { template } from '@factoria-js/template'
import { createTestApp } from '@factoria-js/testing'
import { view } from '@factoria-js/view'
import { always, defer, inertia, optional } from '../src/index.ts'
import type { InertiaOptions, InertiaPage } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-inertia-'))

before(() => {
  mkdirSync(join(root, 'resources', 'views'), { recursive: true })
  writeFileSync(join(root, 'resources', 'views', 'app.tpl.html'), '<!doctype html><html><head>@inertiaHead</head><body>@inertia</body></html>')
})
after(() => rmSync(root, { recursive: true, force: true }))

const unescape = (text: string): string => text.replace(/&(quot|amp|lt|gt|#39|#96);/g, (_, e: string) => ({ quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'", '#96': '`' })[e]!)

function pageOf(html: string): InertiaPage {
  const match = /<div id="app" data-page="([^"]*)">/.exec(html)
  assert.ok(match, 'root element with data-page')
  return JSON.parse(unescape(match[1]!)) as InertiaPage
}

async function appWith(options: InertiaOptions = { version: 'v1' }) {
  return createTestApp({
    rootDir: root,
    environment: 'test',
    plugins: [http(), view(), template({ cacheDir: join(root, 'storage', 'views') }), inertia(options)],
    routes: (router) => {
      router.get('/users', (ctx) => ctx.inertia.render('Users/Index', { users: [{ id: 1, name: '</div><b>"x"</b>' }] }))
      router.get('/users/:id', (ctx) => ctx.inertia.render('Users/Show', { id: ctx.params['id'] }))
      router.put('/users/:id', (ctx) => ctx.inertia.redirect('/users'))
      router.patch('/users/:id', (ctx) => ctx.response.redirect('/users'))
      router.post('/users', (ctx) => ctx.inertia.redirect('/users'))
      router.delete('/users/:id', (ctx) => ctx.inertia.location('https://example.com/bye'))
      router.get('/partial', (ctx) =>
        ctx.inertia.render('Dash', {
          a: () => 'A',
          b: async () => 'B',
          c: 'C',
          opt: optional(() => 'OPT'),
          always: always('ALWAYS'),
          later: defer(() => 'LATER', 'stats'),
        }),
      )
      router.get('/shared', (ctx) => {
        ctx.inertia.share('flash', 'saved')
        return ctx.inertia.render('Plain', { x: 1 })
      })
    },
  })
}

const inertiaHeaders = (extra: Record<string, string> = {}) => ({ 'x-inertia': 'true', 'x-inertia-version': 'v1', ...extra })

describe('inertia protocol', () => {
  it('first visit: HTML with the page in data-page, then an X-Inertia visit returns the JSON of another page', async () => {
    await using test = await appWith()
    const first = await test.http.get('/users')
    first.assertStatus(200)
    assert.match(first.headers.get('content-type') ?? '', /^text\/html/)
    assert.match(first.headers.get('vary') ?? '', /X-Inertia/)
    const page = pageOf(first.text)
    assert.deepEqual(page, { component: 'Users/Index', props: { users: [{ id: 1, name: '</div><b>"x"</b>' }] }, url: '/users', version: 'v1' })
    assert.doesNotMatch(first.text, /<b>"x"<\/b>/)

    const next = await test.http.get('/users/7?tab=a', { headers: inertiaHeaders() })
    next.assertStatus(200)
    assert.match(next.headers.get('content-type') ?? '', /^application\/json/)
    assert.equal(next.headers.get('x-inertia'), 'true')
    assert.match(next.headers.get('vary') ?? '', /X-Inertia/)
    assert.deepEqual(next.json(), { component: 'Users/Show', props: { id: '7' }, url: '/users/7?tab=a', version: 'v1' })
  })

  it('an asset version mismatch on GET is a 409 with X-Inertia-Location', async () => {
    await using test = await appWith()
    const response = await test.http.get('/users', { headers: inertiaHeaders({ 'x-inertia-version': 'old' }) })
    response.assertStatus(409)
    assert.equal(response.headers.get('x-inertia-location'), 'http://localhost/users')
    assert.equal(response.text, '')
    // A missing version counts as a mismatch too, but a plain browser visit is never affected.
    ;(await test.http.get('/users', { headers: { 'x-inertia': 'true' } })).assertStatus(409)
    ;(await test.http.get('/users')).assertStatus(200)
  })

  it('partial reloads return only the requested props, and always-props', async () => {
    await using test = await appWith()
    const full = (await test.http.get('/partial', { headers: inertiaHeaders() })).json<InertiaPage>()
    assert.deepEqual(full.props, { a: 'A', b: 'B', c: 'C', always: 'ALWAYS' })
    assert.deepEqual(full.deferredProps, { stats: ['later'] })

    const partial = await test.http.get('/partial', { headers: inertiaHeaders({ 'x-inertia-partial-component': 'Dash', 'x-inertia-partial-data': 'a,opt,later' }) })
    assert.deepEqual(partial.json<InertiaPage>().props, { a: 'A', opt: 'OPT', later: 'LATER', always: 'ALWAYS' })
    assert.equal(partial.json<InertiaPage>().deferredProps, undefined)

    const except = await test.http.get('/partial', { headers: inertiaHeaders({ 'x-inertia-partial-component': 'Dash', 'x-inertia-partial-except': 'a,b' }) })
    assert.deepEqual(except.json<InertiaPage>().props, { c: 'C', always: 'ALWAYS' })

    // Partial headers for another component are ignored.
    const other = await test.http.get('/partial', { headers: inertiaHeaders({ 'x-inertia-partial-component': 'Other', 'x-inertia-partial-data': 'a' }) })
    assert.deepEqual(other.json<InertiaPage>().props, { a: 'A', b: 'B', c: 'C', always: 'ALWAYS' })
  })

  it('shared props from the options and from ctx.inertia.share reach every page', async () => {
    await using test = await appWith({ version: 'v1', share: (ctx) => ({ app: 'demo', path: ctx.url.pathname }) })
    const page = (await test.http.get('/shared', { headers: inertiaHeaders() })).json<InertiaPage>()
    assert.deepEqual(page.props, { app: 'demo', path: '/shared', flash: 'saved', x: 1 })
  })

  it('redirects after PUT/PATCH/DELETE are 303, POST stays 302', async () => {
    await using test = await appWith()
    const put = await test.http.put('/users/1', { headers: inertiaHeaders(), json: {} })
    put.assertStatus(303)
    assert.equal(put.headers.get('location'), '/users')
    // ctx.response.redirect() is converted for Inertia requests as well.
    ;(await test.http.patch('/users/1', { headers: inertiaHeaders(), json: {} })).assertStatus(303)
    ;(await test.http.post('/users', { headers: inertiaHeaders(), json: {} })).assertStatus(302)
  })

  it('location() sends Inertia clients to an external URL with a 409', async () => {
    await using test = await appWith()
    const response = await test.http.delete('/users/1', { headers: inertiaHeaders() })
    response.assertStatus(409)
    assert.equal(response.headers.get('x-inertia-location'), 'https://example.com/bye')
  })

  it('the version can be a function and defaults to empty', async () => {
    await using test = await appWith({ version: async () => 'dyn' })
    assert.equal(pageOf((await test.http.get('/users')).text).version, 'dyn')
    await using plain = await appWith({})
    assert.equal(pageOf((await plain.http.get('/users')).text).version, '')
    ;(await plain.http.get('/users', { headers: { 'x-inertia': 'true', 'x-inertia-version': '' } })).assertStatus(200)
  })

  it('SSR hook: body and head are rendered into the root view on the first visit only', async () => {
    const seen: string[] = []
    await using test = await appWith({
      version: 'v1',
      ssr: async (page) => {
        seen.push(page.component)
        return { head: '<title>SSR</title>', body: `<h1>${page.component}</h1>` }
      },
    })
    const first = await test.http.get('/users')
    assert.match(first.text, /<head><title>SSR<\/title><\/head>/)
    assert.match(first.text, /data-page="[^"]*"><h1>Users\/Index<\/h1><\/div>/)
    await test.http.get('/users', { headers: inertiaHeaders() })
    assert.deepEqual(seen, ['Users/Index'])
  })

  it('refuses prototype keys as prop names', async () => {
    await using test = await createTestApp({
      rootDir: root,
      plugins: [http(), view(), template({ cacheDir: join(root, 'storage', 'views') }), inertia()],
      routes: (router) => router.get('/bad', (ctx) => ctx.inertia.render('X', JSON.parse('{"__proto__": 1}') as Record<string, unknown>)),
    })
    ;(await test.http.get('/bad')).assertProblem(500, 'FCT_E109')
  })
})
