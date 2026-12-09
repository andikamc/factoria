import assert from 'node:assert/strict'
import { access } from '@factoria-js/support/fs/promises'
import { describe, it } from 'node:test'
import { createTestApp, tempDir } from '../src/index.ts'

describe('withCookies()', () => {
  it('stores Set-Cookie values and sends them on later requests', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.get('/login', () => {
          const response = new Response('ok')
          response.headers.append('set-cookie', 'sid=abc; Path=/; HttpOnly')
          response.headers.append('set-cookie', 'theme=dark; Secure')
          return response
        })
        router.get('/whoami', ({ headers }) => ({ cookie: headers.get('cookie') }))
      },
    })
    const client = testApp.http.withCookies()
    await client.get('/login')
    assert.deepEqual(client.cookies(), { sid: 'abc', theme: 'dark' })
    ;(await client.get('/whoami')).assertJson({ cookie: 'sid=abc; theme=dark' })
    ;(await testApp.http.get('/whoami')).assertJson({ cookie: null })
  })

  it('deletes a cookie on Max-Age=0 or a past Expires', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.get('/set', () => {
          const response = new Response('ok')
          response.headers.append('set-cookie', 'a=1')
          response.headers.append('set-cookie', 'b=2')
          return response
        })
        router.get('/clear', () => {
          const response = new Response('ok')
          response.headers.append('set-cookie', 'a=; Max-Age=0')
          response.headers.append('set-cookie', 'b=; Expires=Thu, 01 Jan 1970 00:00:00 GMT')
          return response
        })
      },
    })
    const client = testApp.http.withCookies()
    await client.get('/set')
    assert.deepEqual(client.cookies(), { a: '1', b: '2' })
    await client.get('/clear')
    assert.deepEqual(client.cookies(), {})
  })

  it('lets an explicit Cookie header win over the jar', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.get('/set', () => {
          const response = new Response('ok')
          response.headers.append('set-cookie', 'sid=jar')
          return response
        })
        router.get('/whoami', ({ headers }) => ({ cookie: headers.get('cookie') }))
      },
    })
    const client = testApp.http.withCookies()
    await client.get('/set')
    ;(await client.get('/whoami', { headers: { cookie: 'sid=manual' } })).assertJson({ cookie: 'sid=manual' })
  })

  it('keeps the same jar through withHeaders()', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.get('/set', () => {
          const response = new Response('ok')
          response.headers.append('set-cookie', 'sid=abc')
          return response
        })
        router.get('/whoami', ({ headers }) => ({ cookie: headers.get('cookie'), token: headers.get('authorization') }))
      },
    })
    const client = testApp.http.withCookies()
    const authed = client.withHeaders({ authorization: 'Bearer t' })
    await authed.get('/set')
    assert.deepEqual(client.cookies(), { sid: 'abc' })
    assert.deepEqual(authed.cookies(), { sid: 'abc' })
    ;(await authed.get('/whoami')).assertJson({ cookie: 'sid=abc', token: 'Bearer t' })
  })
})

describe('stream()', () => {
  it('resolves the raw response without reading the body', async () => {
    await using testApp = await createTestApp({
      routes: (router) => {
        router.get('/events', () => new Response('data: one\n\ndata: two\n\n', { headers: { 'content-type': 'text/event-stream' } }))
      },
    })
    const response = await testApp.http.stream('/events')
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    assert.equal(response.bodyUsed, false)
    assert.equal(await response.text(), 'data: one\n\ndata: two\n\n')
  })
})

describe('createTestApp setup', () => {
  it('runs setup after start and before resolving', async () => {
    const seen: string[] = []
    await using testApp = await createTestApp({
      setup: async (app) => {
        seen.push(app.state)
      },
    })
    assert.deepEqual(seen, ['ready'])
    assert.equal(testApp.app.state, 'ready')
  })

  it('closes the app and rethrows when setup throws', async () => {
    const boom = new Error('migration failed')
    const seen: { app?: { state: string } } = {}
    await assert.rejects(
      createTestApp({
        setup: (app) => {
          seen.app = app
          throw boom
        },
      }),
      (error: unknown) => error === boom,
    )
    assert.equal(seen.app?.state, 'terminated')
  })
})

describe('tempDir()', () => {
  it('creates a directory and removes it on disposal', async () => {
    let path: string | undefined
    {
      await using dir = await tempDir('wave1-')
      path = dir.path
      await access(dir.path)
    }
    await assert.rejects(access(path!), { code: 'ENOENT' })
  })
})
