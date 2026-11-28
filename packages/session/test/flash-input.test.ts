import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { view } from '@factoria-js/view'
import { OLD_INPUT_KEY, flashInput, old, session, shareFlash } from '../src/index.ts'

const cookieOf = (setCookie: string | null): string => (setCookie ?? '').split(';')[0] ?? ''

describe('shareFlash option and middleware', () => {
  it('shares configured flash keys with @factoria-js/view for the next render only', async () => {
    await using app = await createTestApp({
      plugins: [http(), view(), session({ store: 'memory', shareFlash: ['notice', 'errors'] })],
      routes: (router) => {
        router.post('/save', { use: ['session'] }, ({ session: s }) => {
          s.put('permanent', 'kept')
          s.flash('notice', 'Saved!')
          s.flash('secretFlash', 'not-shared')
          return { ok: true }
        })
        router.get('/page', { use: ['session'] }, (ctx) => ({
          shared: { ...ctx.view.shared },
          fromSession: ctx.session.get('notice') ?? null,
        }))
      },
    })

    app.app.container.make('view.registry').register('stub', {
      render: (_name, data) => Promise.resolve(JSON.stringify(data)),
    })

    const saved = await app.http.post('/save')
    const cookie = cookieOf(saved.headers.get('set-cookie'))

    // Next request sees 'notice' shared on ctx.view, not 'secretFlash' or permanent 'kept'.
    const first = (await app.http.get('/page', { headers: { cookie } })).json<{ shared: Record<string, unknown>; fromSession: string | null }>()
    assert.deepEqual(first.shared, { notice: 'Saved!' })
    assert.equal(first.fromSession, 'Saved!')

    // Subsequent request has no flash left to share.
    const second = (await app.http.get('/page', { headers: { cookie } })).json<{ shared: Record<string, unknown>; fromSession: string | null }>()
    assert.deepEqual(second.shared, {})
    assert.equal(second.fromSession, null)
  })

  it('works cleanly when @factoria-js/view is not installed and renders via ctx.view.render()', async () => {
    await using noView = await createTestApp({
      plugins: [http(), session({ store: 'memory', shareFlash: ['notice'] })],
      routes: (router) => {
        router.post('/save', { use: ['session'] }, ({ session: s }) => {
          s.flash('notice', 'ok')
          return { ok: true }
        })
        router.get('/page', { use: ['session'] }, ({ session: s }) => ({ notice: s.get('notice') ?? null }))
      },
    })
    const cookieNoView = cookieOf((await noView.http.post('/save')).headers.get('set-cookie'))
    assert.deepEqual((await noView.http.get('/page', { headers: { cookie: cookieNoView } })).json(), { notice: 'ok' })

    await using withView = await createTestApp({
      plugins: [http(), view(), session({ store: 'memory' })],
      routes: (router) => {
        router.post('/save', { use: ['session'] }, ({ session: s }) => {
          s.flash('notice', 'Rendered!')
          return { ok: true }
        })
        router.get('/view', { use: ['session', shareFlash(['notice'])] }, (ctx) => ctx.view.render('home', { title: 'Home' }))
      },
    })
    withView.app.container.make('view.registry').register('stub', {
      render: (name, data) => Promise.resolve(JSON.stringify({ name, data })),
    })
    const cookieView = cookieOf((await withView.http.post('/save')).headers.get('set-cookie'))
    const rendered = (await withView.http.get('/view', { headers: { cookie: cookieView } })).json<{ name: string; data: Record<string, unknown> }>()
    assert.deepEqual(rendered, { name: 'home', data: { title: 'Home', notice: 'Rendered!' } })
  })

  it('rejects forbidden shareFlash keys at boot', async () => {
    await assert.rejects(
      createTestApp({ plugins: [http(), session({ store: 'memory', shareFlash: ['__proto__'] })] }),
      (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === 'FCT_E090',
    )
    assert.throws(() => shareFlash(['']), (error: unknown) => (error as { code?: string }).code === 'FCT_E090')
  })
})

describe('flashInput and old helpers', () => {
  it('flashes form input for the next request only and never flashes sensitive fields', async () => {
    await using app = await createTestApp({
      plugins: [http(), session({ store: 'memory' })],
      routes: (router) => {
        router.post('/register', { use: ['session'] }, ({ session: s }) => {
          s.flashInput?.(
            {
              email: 'ana@example.com',
              shippingAddress: { city: 'Jakarta', zip: '12345' },
              password: 'hunter2',
              password_confirmation: 'hunter2',
              currentPassword: 'old',
              csrf_token: 'tok',
              apiKey: 'secret-key',
              nested: { secretNote: 'hide', note: 'keep' },
              pinCode: '9999',
            },
            { except: ['pinCode'] },
          )
          return { ok: true }
        })
        router.get('/form', { use: ['session'] }, ({ session: s }) => ({
          email: s.old?.('email'),
          city: s.old?.('shippingAddress.city'),
          password: s.old?.('password'),
          confirm: s.old?.('password_confirmation'),
          currentPassword: s.old?.('currentPassword'),
          csrf: s.old?.('csrf_token'),
          apiKey: s.old?.('apiKey'),
          secretNote: s.old?.('nested.secretNote'),
          note: s.old?.('nested.note'),
          pinCode: s.old?.('pinCode'),
          missing: s.old?.('missing', 'fallback'),
          raw: s.get(OLD_INPUT_KEY),
        }))
      },
    })

    const cookie = cookieOf((await app.http.post('/register')).headers.get('set-cookie'))
    const first = (await app.http.get('/form', { headers: { cookie } })).json<Record<string, unknown>>()
    assert.equal(first.email, 'ana@example.com')
    assert.equal(first.city, 'Jakarta')
    assert.equal(first.note, 'keep')
    assert.equal(first.missing, 'fallback')
    // Sensitive keys and except keys are completely omitted (not even [REDACTED]).
    assert.equal(first.password, undefined)
    assert.equal(first.confirm, undefined)
    assert.equal(first.currentPassword, undefined)
    assert.equal(first.csrf, undefined)
    assert.equal(first.apiKey, undefined)
    assert.equal(first.secretNote, undefined)
    assert.equal(first.pinCode, undefined)
    assert.deepEqual(first.raw, {
      email: 'ana@example.com',
      shippingAddress: { city: 'Jakarta', zip: '12345' },
      nested: { note: 'keep' },
    })

    // Flashed old input is spent on the subsequent request.
    const second = (await app.http.get('/form', { headers: { cookie } })).json<Record<string, unknown>>()
    assert.equal(second.email, undefined)
    assert.equal(second.missing, 'fallback')
  })

  it('standalone flashInput() and old() work with any Session implementation and reject non-objects', () => {
    const flashed = new Map<string, unknown>()
    const mockSession = {
      id: 'id',
      isNew: false,
      get: ((key: string) => flashed.get(key)) as never,
      put() {},
      forget() {},
      flash(key: string, value: unknown) {
        flashed.set(key, value)
      },
      all: () => ({}),
      regenerate: async () => {},
      invalidate: async () => {},
    }
    flashInput(mockSession, { name: 'Ana', 'a.b': 'dotted', secret: 'nope' })
    assert.equal(old(mockSession, 'name'), 'Ana')
    assert.equal(old(mockSession, 'a.b'), 'dotted')
    assert.equal(old(mockSession, 'secret'), undefined)
    assert.equal(old(mockSession, '__proto__'), undefined)
    assert.throws(() => flashInput(mockSession, ['not', 'object'] as never), { code: 'FCT_E042' })
  })
})
