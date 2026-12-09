import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { template } from '@factoria-js/template'
import { createTestApp } from '@factoria-js/testing'
import { view } from '@factoria-js/view'
import { always, deepMerge, defer, inertia, merge, optional, scroll } from '../src/index.ts'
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
const scrollHeaders = (component: string, prop: string) =>
  inertiaHeaders({ 'x-inertia-partial-component': component, 'x-inertia-partial-data': prop })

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

/** An offset page of one item, as the database `Page` has it (`page` and `lastPage` are what scroll() reads). */
const fakePage = (page: number, lastPage: number) => ({ data: [{ id: page }], page, lastPage })

async function feedApp(options: InertiaOptions = { version: 'v1' }) {
  return createTestApp({
    rootDir: root,
    environment: 'test',
    plugins: [http(), view(), template({ cacheDir: join(root, 'storage', 'views') }), inertia(options)],
    routes: (router) => {
      router.get('/plain', (ctx) => ctx.inertia.render('Plain', { x: 1 }))
      router.get('/public', (ctx) => ctx.inertia.render('Public', { x: 1 }, { encryptHistory: false }))
      router.get('/secret', (ctx) => ctx.inertia.render('Secret', { x: 1 }, { encryptHistory: true }))
      router.post('/logout', (ctx) => ctx.inertia.render('Login', {}, { clearHistory: true }))
      router.get('/posts', (ctx) => {
        const page = Number(ctx.url.searchParams.get('page') ?? '1')
        return ctx.inertia.render('Posts', { posts: scroll(() => fakePage(page, 3)) })
      })
      router.get('/feed', (ctx) => ctx.inertia.render('Feed', { items: scroll({ data: [{ id: 9 }], next: 'c2' }) }))
      router.get('/chat', (ctx) =>
        ctx.inertia.render('Chat', {
          messages: merge(['m2'], { prepend: true }),
          feed: merge({ data: [{ id: 1 }] }, { append: 'data', matchOn: 'id' }),
          tree: deepMerge({ messages: [{ id: 4 }] }, { matchOn: 'messages.id' }),
          tags: merge(['x']),
        }),
      )
      router.get('/bad-merge', (ctx) => ctx.inertia.render('Bad', { list: merge([], { matchOn: '__proto__' }) }))
    },
  })
}

describe('history encryption and clearing', () => {
  it('encryptHistory: the plugin default applies, and a response overrides it in both directions', async () => {
    const headers = inertiaHeaders()
    await using on = await feedApp({ version: 'v1', encryptHistory: true })
    assert.equal((await on.http.get('/plain', { headers })).json<InertiaPage>().encryptHistory, true)
    assert.equal((await on.http.get('/public', { headers })).json<InertiaPage>().encryptHistory, false)
    assert.equal(pageOf((await on.http.get('/plain')).text).encryptHistory, true)

    await using off = await feedApp()
    assert.equal('encryptHistory' in (await off.http.get('/plain', { headers })).json<InertiaPage>(), false)
    assert.equal((await off.http.get('/secret', { headers })).json<InertiaPage>().encryptHistory, true)
  })

  it('clearHistory is sent only when a response sets it', async () => {
    await using test = await feedApp()
    const headers = inertiaHeaders()
    const logout = (await test.http.post('/logout', { headers, json: {} })).json<InertiaPage>()
    assert.equal(logout.clearHistory, true)
    assert.equal('encryptHistory' in logout, false)
    assert.equal('clearHistory' in (await test.http.get('/plain', { headers })).json<InertiaPage>(), false)
  })

  it('a page that uses none of the new options has only the protocol keys', async () => {
    await using test = await feedApp()
    const page = (await test.http.get('/plain', { headers: inertiaHeaders() })).json<InertiaPage>()
    assert.deepEqual(Object.keys(page).toSorted(), ['component', 'props', 'url', 'version'])
  })
})

describe('merge and deep merge props', () => {
  it('merge, prepend, deepMerge and matchOn are listed on partial reloads only', async () => {
    await using test = await feedApp()
    const full = (await test.http.get('/chat', { headers: inertiaHeaders() })).json<InertiaPage>()
    assert.deepEqual(full.props, { messages: ['m2'], feed: { data: [{ id: 1 }] }, tree: { messages: [{ id: 4 }] }, tags: ['x'] })
    assert.equal(full.mergeProps, undefined)
    assert.equal(full.prependProps, undefined)
    assert.equal(full.deepMergeProps, undefined)
    assert.equal(full.matchPropsOn, undefined)

    const partial = (await test.http.get('/chat', { headers: inertiaHeaders({ 'x-inertia-partial-component': 'Chat', 'x-inertia-partial-data': 'messages,feed,tree,tags' }) })).json<InertiaPage>()
    assert.deepEqual(partial.mergeProps, ['feed.data', 'tags'])
    assert.deepEqual(partial.prependProps, ['messages'])
    assert.deepEqual(partial.deepMergeProps, ['tree'])
    assert.deepEqual(partial.matchPropsOn, ['feed.data.id', 'tree.messages.id'])
  })

  it('a merge prop that is not requested is left out of the partial reload', async () => {
    await using test = await feedApp()
    const partial = (await test.http.get('/chat', { headers: inertiaHeaders({ 'x-inertia-partial-component': 'Chat', 'x-inertia-partial-data': 'tags' }) })).json<InertiaPage>()
    assert.deepEqual(partial.props, { tags: ['x'] })
    assert.deepEqual(partial.mergeProps, ['tags'])
    assert.equal(partial.prependProps, undefined)
  })

  it('refuses prototype keys in merge paths', async () => {
    await using test = await feedApp()
    ;(await test.http.get('/bad-merge')).assertProblem(500, 'FCT_E109')
  })
})

describe('infinite scroll metadata', () => {
  it('offset pages: previousPage and nextPage at the first, middle and last page', async () => {
    await using test = await feedApp()
    const first = (await test.http.get('/posts?page=1', { headers: scrollHeaders('Posts', 'posts') })).json<InertiaPage>()
    assert.deepEqual(first.scrollProps, { posts: { pageName: 'page', previousPage: null, nextPage: 2, currentPage: 1 } })
    assert.deepEqual(first.mergeProps, ['posts.data'])

    const middle = (await test.http.get('/posts?page=2', { headers: scrollHeaders('Posts', 'posts') })).json<InertiaPage>()
    assert.deepEqual(middle.scrollProps, { posts: { pageName: 'page', previousPage: 1, nextPage: 3, currentPage: 2 } })

    const last = (await test.http.get('/posts?page=3', { headers: scrollHeaders('Posts', 'posts') })).json<InertiaPage>()
    assert.deepEqual(last.scrollProps, { posts: { pageName: 'page', previousPage: 2, nextPage: null, currentPage: 3 } })
  })

  it('a full visit sends the value and the scroll metadata, but no merge entries', async () => {
    await using test = await feedApp()
    const full = (await test.http.get('/posts?page=2', { headers: inertiaHeaders() })).json<InertiaPage>()
    assert.deepEqual(full.props, { posts: { data: [{ id: 2 }], page: 2, lastPage: 3 } })
    assert.equal(full.scrollProps?.['posts']?.nextPage, 3)
    assert.equal(full.mergeProps, undefined)
  })

  it('cursor pages: previousPage and currentPage are null, nextPage is the cursor', async () => {
    await using test = await feedApp()
    const page = (await test.http.get('/feed', { headers: scrollHeaders('Feed', 'items') })).json<InertiaPage>()
    assert.deepEqual(page.scrollProps, { items: { pageName: 'page', previousPage: null, nextPage: 'c2', currentPage: null } })
    assert.deepEqual(page.mergeProps, ['items.data'])
    assert.deepEqual(page.props, { items: { data: [{ id: 9 }], next: 'c2' } })
  })
})
