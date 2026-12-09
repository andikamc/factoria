import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { auth, definePolicy, sessionGuard } from '@factoria-js/auth'
import type { AuthUser, UserProvider } from '@factoria-js/auth'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { security } from '@factoria-js/security'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'
import type { TestApp } from '@factoria-js/testing'
import { admin, resource } from '../src/index.ts'
import { escapeHtml } from '@factoria-js/support'
import { escapeLike, fieldKindFor } from '../src/html.ts'
import { buildFields } from '../src/fields.ts'
import { parseListParams } from '../src/list-query.ts'

interface Person extends AuthUser {
  readonly id: number
  readonly staff: boolean
}
const people = new Map<string, Person>([
  ['1', { id: 1, staff: true }],
  ['2', { id: 2, staff: false }],
])
const provider: UserProvider<Person> = { findById: (id) => Promise.resolve(people.get(String(id))) }
const web = sessionGuard({ provider })
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' }

class Post extends Model.define('posts', {
  id: col.increments(),
  title: col.string(80),
  body: col.text().nullable(),
  status: col.string(20),
  views: col.integer().default(0),
  published: col.boolean().default(false),
  internal: col.string(80).nullable(),
}) {}

class Vault extends Model.define('vaults', { id: col.increments(), note: col.string(80) }) {}

const staff = definePolicy({
  viewAny: (user: Person) => user.staff,
  view: (user: Person) => user.staff,
  create: (user: Person) => user.staff,
  update: (user: Person) => user.staff,
  delete: (user: Person) => user.staff,
})

const dbConfig = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })
const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

async function makeApp(): Promise<TestApp> {
  const test = await createTestApp({
    plugins: [
      http(),
      database(dbConfig),
      session({ store: 'memory', cookie: { secure: true } }),
      security(),
      auth({ guards: { web }, default: 'web' }),
      admin({
        path: '/admin',
        resources: [
          resource(Post, {
            columns: ['id', 'title', 'status', 'views'],
            fields: ['title', 'body', 'status', 'views', 'published'],
            sortable: ['title', 'views'],
            searchable: ['title'],
            enums: { status: ['draft', 'live'] },
            policy: staff,
          }),
          // No policy at all: deny by default.
          resource(Vault, { columns: ['id', 'note'], fields: ['note'] }),
        ],
      }),
    ],
    routes: (router) => {
      router.post('/login/:id', { use: ['session'] }, async (ctx) => {
        const user = people.get(ctx.params.id)
        if (user !== undefined) await web.login(ctx, user)
        return { ok: true }
      })
    },
  })
  const db = test.app.container.make('db')
  await db.rawQuery('create table posts (id integer primary key autoincrement, title text not null, body text, status text not null, views integer not null default 0, published integer not null default 0, internal text)')
  await db.rawQuery('create table vaults (id integer primary key autoincrement, note text not null)')
  useDatabase(db)
  return test
}

async function signIn(test: TestApp, id: number): Promise<{ cookie: string }> {
  const response = await test.http.post(`/login/${id}`)
  return { cookie: cookieOf(response.headers.get('set-cookie')) }
}

async function count(test: TestApp, table: string): Promise<number> {
  const db = test.app.container.make('db')
  if (table === 'factoria_admin_audit' && !(await db.schema.hasTable(table))) return 0
  return Number((await db.from(table).count()) as unknown as number)
}

describe('mounting', () => {
  it('a registered model gets list, show, create, edit and delete routes under the path', async () => {
    await using test = await makeApp()
    const patterns = test.app.container.make('http.router').list().map((route) => `${route.method} ${route.pattern}`)
    for (const expected of ['GET /admin/posts', 'GET /admin/posts/create', 'POST /admin/posts', 'GET /admin/posts/:id', 'GET /admin/posts/:id/edit', 'POST /admin/posts/:id', 'GET /admin/posts/:id/delete', 'POST /admin/posts/:id/delete', 'GET /admin/vaults']) {
      assert.ok(patterns.includes(expected), `missing ${expected}`)
    }
  })
})

describe('every route is authenticated and policy-checked', () => {
  it('ACCEPTANCE: walks every admin route as a user without permission: 403, nothing read, nothing written', async () => {
    await using test = await makeApp()
    const owner = await signIn(test, 1)
    await test.http.post('/admin/posts', { form: { title: 'secret-title', status: 'draft' }, headers: { ...owner, ...SAME_ORIGIN } })
    const before = { posts: await count(test, 'posts'), audit: await count(test, 'factoria_admin_audit') }
    assert.equal(before.posts, 1)

    const intruder = await signIn(test, 2)
    const routes = test.app.container.make('http.router').list().filter((route) => route.pattern.startsWith('/admin'))
    assert.ok(routes.length >= 10)
    for (const route of routes) {
      const path = route.pattern.replace(':id', '1')
      const headers = { ...intruder, ...SAME_ORIGIN }
      const response = route.method === 'GET' ? await test.http.get(path, { headers }) : await test.http.post(path, { form: { title: 'hacked', status: 'live', note: 'x' }, headers })
      assert.equal(response.status, 403, `${route.method} ${path}`)
      assert.ok(!response.text.includes('secret-title'), `${route.method} ${path} leaked a record`)
    }
    assert.equal(await count(test, 'posts'), before.posts)
    assert.equal(await count(test, 'vaults'), 0)
    assert.equal(await count(test, 'factoria_admin_audit'), before.audit)
    const row = await test.app.container.make('db').from('posts').first()
    assert.equal(row?.title, 'secret-title')
  })

  it('an anonymous visitor gets 401 on every route and nothing is written', async () => {
    await using test = await makeApp()
    const routes = test.app.container.make('http.router').list().filter((route) => route.pattern.startsWith('/admin'))
    for (const route of routes) {
      const path = route.pattern.replace(':id', '1')
      const response = route.method === 'GET' ? await test.http.get(path) : await test.http.post(path, { form: { title: 'x', status: 'live' }, headers: SAME_ORIGIN })
      assert.equal(response.status, 401, `${route.method} ${path}`)
    }
    assert.equal(await count(test, 'posts'), 0)
  })

  it('a resource without a policy denies even a signed-in staff user (deny by default)', async () => {
    await using test = await makeApp()
    const owner = await signIn(test, 1)
    assert.equal((await test.http.get('/admin/vaults', { headers: owner })).status, 403)
    assert.equal((await test.http.post('/admin/vaults', { form: { note: 'n' }, headers: { ...owner, ...SAME_ORIGIN } })).status, 403)
    assert.equal(await count(test, 'vaults'), 0)
  })

  it('a permitted user can list, create, show, edit and delete', async () => {
    await using test = await makeApp()
    const owner = await signIn(test, 1)
    const headers = { ...owner, ...SAME_ORIGIN }
    assert.equal((await test.http.get('/admin/posts', { headers })).status, 200)
    assert.equal((await test.http.post('/admin/posts', { form: { title: 'First', status: 'draft' }, headers })).status, 303)
    assert.match((await test.http.get('/admin/posts/1', { headers })).text, /First/)
    assert.equal((await test.http.get('/admin/posts/1/edit', { headers })).status, 200)
    assert.equal((await test.http.post('/admin/posts/1', { form: { title: 'Second', status: 'live' }, headers })).status, 303)
    assert.match((await test.http.get('/admin/posts/1', { headers })).text, /Second/)
    assert.equal((await test.http.post('/admin/posts/1/delete', { form: { confirm: 'yes' }, headers })).status, 303)
    assert.equal(await count(test, 'posts'), 0)
    assert.equal((await test.http.get('/admin/posts/1', { headers })).status, 404)
  })
})

describe('lists', () => {
  it('ACCEPTANCE: sorting by a column not in sortable is ignored; page size is capped at 100', () => {
    const options = { columns: ['id'], fields: [], sortable: ['title'], perPage: 5000 }
    assert.equal(parseListParams({ sort: 'internal' }, options).sort, undefined)
    assert.equal(parseListParams({ sort: 'title' }, options).sort, 'title')
    assert.equal(parseListParams({ perPage: '1000' }, options).perPage, 100)
    assert.equal(parseListParams({ page: '-3' }, options).page, 1)
    assert.equal(parseListParams({ page: 'abc' }, options).page, 1)
  })

  it('sorts, pages and searches with LIKE on the listed columns', async () => {
    await using test = await makeApp()
    const owner = await signIn(test, 1)
    const headers = { ...owner, ...SAME_ORIGIN }
    for (const title of ['alpha', 'bravo', 'charlie', '100% sure', 'delta_x']) await test.http.post('/admin/posts', { form: { title, status: 'draft' }, headers })
    const list = await test.http.get('/admin/posts?sort=title&dir=desc', { headers })
    assert.ok(list.text.indexOf('delta_x') < list.text.indexOf('alpha'))
    const found = await test.http.get('/admin/posts?q=brav', { headers })
    assert.match(found.text, /bravo/)
    assert.doesNotMatch(found.text, /alpha/)
    // A bare wildcard must not match everything.
    const wildcard = await test.http.get('/admin/posts?q=%25', { headers })
    assert.doesNotMatch(wildcard.text, /charlie/)
    // An unknown sort column is ignored, not an error and not injected.
    assert.equal((await test.http.get('/admin/posts?sort=internal;drop', { headers })).status, 200)
  })

  it('escapeLike keeps wildcards literal on backslash dialects and drops them elsewhere', () => {
    assert.equal(escapeLike('50%_x\\', true), '50\\%\\_x\\\\')
    assert.equal(escapeLike('50%_x', false), '50x')
  })
})

describe('forms', () => {
  it('maps column types to controls and limits them to fields', () => {
    assert.equal(fieldKindFor('string', false), 'text')
    assert.equal(fieldKindFor('text', false), 'textarea')
    assert.equal(fieldKindFor('boolean', false), 'checkbox')
    assert.equal(fieldKindFor('integer', false), 'number')
    assert.equal(fieldKindFor('decimal', false), 'number')
    assert.equal(fieldKindFor('timestamp', false), 'datetime-local')
    assert.equal(fieldKindFor('string', true), 'select')
    const fields = buildFields(Post, { columns: ['id'], fields: ['title', 'nope', 'status'], enums: { status: ['draft', 'live'] } })
    assert.deepEqual(fields.map((field) => [field.name, field.kind]), [['title', 'text'], ['status', 'select']])
  })

  it('ACCEPTANCE: a field not in fields cannot be written, even when posted', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    await test.http.post('/admin/posts', { form: { title: 'T', status: 'draft', internal: 'pwned', id: '99' }, headers })
    const row = await test.app.container.make('db').from('posts').first()
    assert.equal(row?.internal, null)
    assert.equal(row?.id, 1)
    await test.http.post('/admin/posts/1', { form: { title: 'T2', status: 'draft', internal: 'pwned' }, headers })
    assert.equal((await test.app.container.make('db').from('posts').first())?.internal, null)
  })

  it('shows validation errors next to their field, linked with aria-describedby', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    const response = await test.http.post('/admin/posts', { form: { title: '', status: 'bogus', views: 'abc' }, headers })
    assert.equal(response.status, 422)
    assert.match(response.text, /aria-describedby="f-title-error"/)
    assert.match(response.text, /id="f-title-error"/)
    assert.match(response.text, /aria-describedby="f-status-error"/)
    assert.match(response.text, /aria-describedby="f-views-error"/)
    assert.equal(await count(test, 'posts'), 0)
  })
})

describe('CSRF and deletes', () => {
  it('ACCEPTANCE: a POST without the CSRF token is refused, with the token it works', async () => {
    await using test = await makeApp()
    const owner = await signIn(test, 1)
    const denied = await test.http.post('/admin/posts', { form: { title: 'T', status: 'draft' }, headers: owner })
    assert.ok(denied.status === 403 || denied.status === 419, `got ${denied.status}`)
    assert.equal(await count(test, 'posts'), 0)

    const page = await test.http.get('/admin/posts/create', { headers: owner })
    const token = /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1]
    assert.ok(token)
    const csrfCookie = cookieOf(page.headers.get('set-cookie'))
    const ok = await test.http.post('/admin/posts', { form: { title: 'T', status: 'draft', _csrf: token }, headers: { cookie: `${owner.cookie}; ${csrfCookie}` } })
    assert.equal(ok.status, 303)
    assert.equal(await count(test, 'posts'), 1)
  })

  it('ACCEPTANCE: GET on a delete URL does not delete; it asks for confirmation', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    await test.http.post('/admin/posts', { form: { title: 'T', status: 'draft' }, headers })
    const confirm = await test.http.get('/admin/posts/1/delete', { headers })
    confirm.assertStatus(200)
    assert.equal(await count(test, 'posts'), 1, 'the GET deleted nothing')
    assert.match(confirm.text, /<form method="post" action="\/admin\/posts\/1\/delete">/)
    assert.match(confirm.text, /name="confirm" value="yes"/)
    assert.match(confirm.text, /This cannot be undone/)
    // The show page links to the confirmation; it carries no one-click delete form.
    assert.doesNotMatch((await test.http.get('/admin/posts/1', { headers })).text, /<form method="post" action="\/admin\/posts\/1\/delete">/)
  })

  it('a delete POST without confirm=yes deletes nothing and returns to the confirmation', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    await test.http.post('/admin/posts', { form: { title: 'T', status: 'draft' }, headers })
    const response = await test.http.post('/admin/posts/1/delete', { form: {}, headers })
    assert.equal(response.status, 303)
    assert.equal(response.headers.get('location'), '/admin/posts/1/delete')
    assert.equal(await count(test, 'posts'), 1)
    await test.http.post('/admin/posts/1/delete', { form: { confirm: 'yes' }, headers })
    assert.equal(await count(test, 'posts'), 0)
  })
})

describe('audit log', () => {
  it('ACCEPTANCE: after an edit the audit log has one entry with the changed field names, never values', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    await test.http.post('/admin/posts', { form: { title: 'Original', status: 'draft' }, headers })
    await test.http.post('/admin/posts/1', { form: { title: 'Changed-value-77', status: 'draft' }, headers })
    await test.http.post('/admin/posts/1/delete', { form: { confirm: 'yes' }, headers })
    const rows = await test.app.container.make('db').from('factoria_admin_audit').orderBy('at', 'asc').get()
    assert.deepEqual(rows.map((row) => row.action).toSorted(), ['create', 'delete', 'update'])
    const update = rows.find((row) => row.action === 'update')
    assert.ok(update)
    assert.deepEqual(JSON.parse(String(update.fields)), ['title'])
    assert.equal(update.user_id, '1')
    assert.equal(update.resource, 'posts')
    assert.equal(update.record_id, '1')
    assert.ok(!JSON.stringify(rows).includes('Changed-value-77'))
    assert.ok(!JSON.stringify(rows).includes('Original'))
  })

  it('an edit that changes nothing writes no audit entry', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    await test.http.post('/admin/posts', { form: { title: 'Same', status: 'draft' }, headers })
    await test.http.post('/admin/posts/1', { form: { title: 'Same', status: 'draft' }, headers })
    assert.equal(await count(test, 'factoria_admin_audit'), 1)
  })
})

describe('escaping and accessibility', () => {
  it('ACCEPTANCE: a value containing <script> renders escaped', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    const payload = '<script>alert(1)</script>'
    await test.http.post('/admin/posts', { form: { title: payload, status: 'draft' }, headers })
    for (const path of ['/admin/posts', '/admin/posts/1', '/admin/posts/1/edit']) {
      const page = await test.http.get(path, { headers })
      assert.doesNotMatch(page.text, /<script>alert/, path)
      assert.match(page.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, path)
    }
    const search = await test.http.get(`/admin/posts?q=${encodeURIComponent('"><script>x</script>')}`, { headers })
    assert.doesNotMatch(search.text, /<script>x/)
  })

  it('labels every control, has a skip link, a main landmark and the page language', async () => {
    await using test = await makeApp()
    const headers = { ...(await signIn(test, 1)), ...SAME_ORIGIN }
    const page = (await test.http.get('/admin/posts/create', { headers })).text
    assert.match(page, /<html lang="en">/)
    assert.match(page, /<a class="skip" href="#main">/)
    assert.match(page, /<main id="main">/)
    for (const name of ['title', 'body', 'status', 'views', 'published']) assert.match(page, new RegExp(`<label for="f-${name}">`))
    assert.match(page, /<textarea id="f-body"/)
    assert.match(page, /<select id="f-status"/)
    assert.match(page, /type="checkbox" id="f-published"/)
    assert.match(page, /type="number"[^>]*id="f-views"/)
  })

  it('escapeHtml escapes every context-breaking character', () => {
    assert.equal(escapeHtml(`<a href="x" onclick='y'>&\``), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&#96;')
    assert.equal(escapeHtml(null), '')
  })
})
