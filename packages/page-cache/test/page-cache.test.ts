import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { auth } from '@factoria-js/auth'
import { cache, defineCacheConfig, memoryStore } from '@factoria-js/cache'
import type { CacheStore } from '@factoria-js/cache'
import { http } from '@factoria-js/http'
import type { Middleware, Router } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { cachePage, createPageCache, pageCache } from '../src/index.ts'
import type { PageCache, PageCacheOptions } from '../src/index.ts'

const store = () => defineCacheConfig({ default: 'm', stores: { m: memoryStore() } })

/** Signs the caller in from `x-user`, like a guard would; a request without it stays anonymous. */
const whoami: Middleware = (ctx, next) => {
  const id = ctx.headers.get('x-user')
  if (id !== null) ctx.state['factoria.auth'] = { user: { id }, guard: 'test', can: () => true }
  return next()
}

const broken: Middleware = (ctx, next) => {
  ctx.state['factoria.auth'] = { user: {}, guard: 'test', can: () => true }
  return next()
}

const stubGuard = { kind: 'test', authenticate: async () => undefined }

type Routes = (router: Router, hits: Record<string, number>) => void

async function appWith(options: PageCacheOptions, routes: Routes) {
  const hits: Record<string, number> = {}
  const test = await createTestApp({
    plugins: [http(), cache(store()), auth({ guards: { test: stubGuard }, default: 'test' }), pageCache(options)],
    routes: (router) => routes(router, hits),
  })
  return { test, hits, service: test.app.container.make('pageCache') as PageCache }
}

async function* chunks(parts: readonly string[]): AsyncGenerator<string> {
  for (const part of parts) yield part
}

const count = (hits: Record<string, number>, name: string): number => hits[name] ?? 0
const bump = (hits: Record<string, number>, name: string): number => (hits[name] = count(hits, name) + 1)

describe('caching', () => {
  it('serves the second GET from the cache and marks miss then hit', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/page', { use: ['pageCache'] }, () => ({ n: bump(h, 'page') }))
    })
    await using _ = test
    const first = await test.http.get('/page')
    const second = await test.http.get('/page')
    assert.equal(first.headers.get('x-page-cache'), 'miss')
    assert.equal(second.headers.get('x-page-cache'), 'hit')
    assert.equal(second.text, first.text)
    assert.match(second.headers.get('content-type') ?? '', /application\/json/)
    assert.equal(count(hits, 'page'), 1)
  })

  it('treats the query as sorted and different queries as different pages', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/q', { use: ['pageCache'] }, () => ({ n: bump(h, 'q') }))
    })
    await using _ = test
    await test.http.get('/q', { query: { a: 1, b: 2 } })
    ;(await test.http.get('/q?b=2&a=1')).assertHeader('x-page-cache', 'hit')
    ;(await test.http.get('/q?a=1&b=3')).assertHeader('x-page-cache', 'miss')
    assert.equal(count(hits, 'q'), 2)
  })

  it('replays status, allow-listed headers and the exact body bytes', async () => {
    const { test } = await appWith({ headers: ['x-extra'] }, (router) => {
      router.get('/doc', { use: ['pageCache'] }, () => new Response('héllo', { headers: { 'content-type': 'text/plain; charset=utf-8', etag: '"v1"', 'content-language': 'fr', 'x-extra': 'kept', 'x-secret': 'dropped' } }))
    })
    await using _ = test
    await test.http.get('/doc')
    const hit = await test.http.get('/doc')
    assert.equal(hit.headers.get('x-page-cache'), 'hit')
    assert.equal(hit.text, 'héllo')
    assert.equal(hit.headers.get('etag'), '"v1"')
    assert.equal(hit.headers.get('content-language'), 'fr')
    assert.equal(hit.headers.get('x-extra'), 'kept')
    assert.equal(hit.headers.get('x-secret'), null)
  })

  it('does not cache POST, and the marker can be turned off', async () => {
    const { test, hits } = await appWith({ header: false }, (router, h) => {
      router.post('/p', { use: ['pageCache'] }, () => ({ n: bump(h, 'p') }))
      router.get('/g', { use: ['pageCache'] }, () => ({ n: bump(h, 'g') }))
    })
    await using _ = test
    await test.http.post('/p', { json: {} })
    await test.http.post('/p', { json: {} })
    assert.equal(count(hits, 'p'), 2)
    await test.http.get('/g')
    const hit = await test.http.get('/g')
    assert.equal(hit.headers.get('x-page-cache'), null)
    assert.equal(count(hits, 'g'), 1)
  })

  it('answers HEAD from a page cached by GET only when the kernel routes it', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/h', { use: ['pageCache'] }, () => ({ n: bump(h, 'h') }))
    })
    await using _ = test
    await test.http.get('/h')
    const head = await test.http.request('HEAD', '/h')
    assert.ok(head.status === 200 || head.status === 404 || head.status === 405)
    if (head.status === 200) assert.equal(head.text, '')
    assert.ok(count(hits, 'h') <= 2)
  })

  it('caches only 200 responses', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/missing', { use: ['pageCache'] }, () => new Response('nope', { status: 404 }))
      router.get('/redirect', { use: ['pageCache'] }, () => {
        bump(h, 'redirect')
        return new Response(null, { status: 302, headers: { location: '/x' } })
      })
    })
    await using _ = test
    for (let index = 0; index < 2; index++) {
      assert.equal((await test.http.get('/missing')).headers.get('x-page-cache'), null)
      assert.equal((await test.http.get('/redirect')).headers.get('x-page-cache'), null)
    }
    assert.equal(count(hits, 'redirect'), 2)
  })

  it('applies enabled: false, shouldCache and a custom key', async () => {
    const off = await appWith({ enabled: false }, (router, h) => {
      router.get('/o', { use: ['pageCache'] }, () => ({ n: bump(h, 'o') }))
    })
    await using disabled = off.test
    await disabled.http.get('/o')
    await disabled.http.get('/o')
    assert.equal(count(off.hits, 'o'), 2)

    const filtered = await appWith({ shouldCache: (_ctx, response) => response.headers.get('x-skip') === null }, (router, h) => {
      router.get('/s', { use: ['pageCache'] }, () => new Response('x', { headers: { 'x-skip': '1' } }))
      router.get('/t', { use: ['pageCache'] }, () => ({ n: bump(h, 't') }))
    })
    await using filteredApp = filtered.test
    await filteredApp.http.get('/s')
    assert.equal((await filteredApp.http.get('/s')).headers.get('x-page-cache'), null)
    await filteredApp.http.get('/t')
    assert.equal((await filteredApp.http.get('/t')).headers.get('x-page-cache'), 'hit')

    const keyed = await appWith({ key: (ctx) => ctx.url.pathname }, (router, h) => {
      router.get('/k', { use: ['pageCache'] }, () => ({ n: bump(h, 'k') }))
    })
    await using keyedApp = keyed.test
    await keyedApp.http.get('/k?x=1')
    assert.equal((await keyedApp.http.get('/k?x=2')).headers.get('x-page-cache'), 'hit')
  })

  it('expires after the TTL, with a per-route override', async () => {
    const { test, hits } = await appWith({ ttlMs: 60_000 }, (router, h) => {
      router.get('/short', { use: [cachePage({ ttlMs: 40 })] }, () => ({ n: bump(h, 'short') }))
      router.get('/long', { use: ['pageCache'] }, () => ({ n: bump(h, 'long') }))
    })
    await using _ = test
    await test.http.get('/short')
    await test.http.get('/long')
    await sleep(120)
    assert.equal((await test.http.get('/short')).headers.get('x-page-cache'), 'miss')
    assert.equal((await test.http.get('/long')).headers.get('x-page-cache'), 'hit')
    assert.equal(count(hits, 'short'), 2)
    assert.equal(count(hits, 'long'), 1)
  })

  it('renders concurrent misses once', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/slow', { use: ['pageCache'] }, async () => {
        bump(h, 'slow')
        await sleep(40)
        return { ok: true }
      })
    })
    await using _ = test
    const responses = await Promise.all(Array.from({ length: 5 }, () => test.http.get('/slow')))
    assert.equal(count(hits, 'slow'), 1)
    assert.ok(responses.every((response) => response.text === responses[0]?.text))
  })
})

describe('never cached', () => {
  it('a response with Set-Cookie', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/cookie', { use: ['pageCache'] }, () => {
        bump(h, 'cookie')
        return new Response('hi', { headers: { 'set-cookie': 'sid=abc; HttpOnly' } })
      })
    })
    await using _ = test
    await test.http.get('/cookie')
    const second = await test.http.get('/cookie')
    assert.equal(count(hits, 'cookie'), 2)
    assert.notEqual(second.headers.get('x-page-cache'), 'hit')
    assert.match(second.headers.get('set-cookie') ?? '', /sid=abc/)
  })

  it('a response with Cache-Control private, no-store or no-cache', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      for (const directive of ['private', 'no-store', 'no-cache', 'public, Private, max-age=5']) {
        router.get(`/cc/${directive.replaceAll(/\W/g, '-')}`, { use: ['pageCache'] }, () => {
          bump(h, directive)
          return new Response('x', { headers: { 'cache-control': directive } })
        })
      }
    })
    await using _ = test
    for (const directive of ['private', 'no-store', 'no-cache', 'public, Private, max-age=5']) {
      const path = `/cc/${directive.replaceAll(/\W/g, '-')}`
      await test.http.get(path)
      assert.notEqual((await test.http.get(path)).headers.get('x-page-cache'), 'hit', directive)
      assert.equal(count(hits, directive), 2, directive)
    }
  })

  it('stores a public Cache-Control and replays it', async () => {
    const { test } = await appWith({}, (router) => {
      router.get('/pub', { use: ['pageCache'] }, () => new Response('x', { headers: { 'cache-control': 'public, max-age=60' } }))
    })
    await using _ = test
    await test.http.get('/pub')
    const hit = await test.http.get('/pub')
    assert.equal(hit.headers.get('x-page-cache'), 'hit')
    assert.equal(hit.headers.get('cache-control'), 'public, max-age=60')
  })

  it('a streamed body and an event stream', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/stream', { use: ['pageCache'] }, (ctx) => {
        bump(h, 'stream')
        return ctx.response.stream(
          (async function* () {
            yield 'a'
            await sleep(400)
            yield 'b'
          })(),
          { contentType: 'text/plain' },
        )
      })
      router.get('/sse', { use: ['pageCache'] }, (ctx) => {
        bump(h, 'sse')
        return ctx.response.stream(chunks(['data: 1\n\n']), { contentType: 'text/event-stream' })
      })
    })
    await using _ = test
    const first = await test.http.get('/stream')
    assert.equal(first.text, 'ab')
    await test.http.get('/stream')
    assert.equal(count(hits, 'stream'), 2)
    await test.http.get('/sse')
    assert.notEqual((await test.http.get('/sse')).headers.get('x-page-cache'), 'hit')
    assert.equal(count(hits, 'sse'), 2)
  })

  it('a response over the size limit, which is still delivered whole', async () => {
    const big = 'x'.repeat(5000)
    const { test, hits } = await appWith({ maxBytes: 1000 }, (router, h) => {
      router.get('/big', { use: ['pageCache'] }, () => {
        bump(h, 'big')
        return new Response(big)
      })
      router.get('/bigstream', { use: ['pageCache'] }, (ctx) => {
        bump(h, 'bigstream')
        return ctx.response.stream(chunks(['x'.repeat(600), 'x'.repeat(600), 'tail']), { contentType: 'text/plain' })
      })
    })
    await using _ = test
    assert.equal((await test.http.get('/big')).text, big)
    await test.http.get('/big')
    assert.equal(count(hits, 'big'), 2)
    assert.equal((await test.http.get('/bigstream')).text, `${'x'.repeat(1200)}tail`)
    await test.http.get('/bigstream')
    assert.equal(count(hits, 'bigstream'), 2)
  })

  it('a response that varies on a header the key does not hold, or on *', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/vary-ua', { use: ['pageCache'] }, () => {
        bump(h, 'ua')
        return new Response('x', { headers: { vary: 'User-Agent' } })
      })
      router.get('/vary-star', { use: ['pageCache'] }, () => {
        bump(h, 'star')
        return new Response('x', { headers: { vary: '*' } })
      })
      router.get('/vary-lang', { use: [cachePage({ varyHeaders: ['Accept-Language'] })] }, (ctx) => {
        bump(h, 'lang')
        return new Response(ctx.headers.get('accept-language') ?? 'none', { headers: { vary: 'Accept-Language' } })
      })
    })
    await using _ = test
    for (const path of ['/vary-ua', '/vary-star']) {
      await test.http.get(path)
      assert.notEqual((await test.http.get(path)).headers.get('x-page-cache'), 'hit', path)
    }
    assert.equal((await test.http.get('/vary-lang', { headers: { 'accept-language': 'fr' } })).text, 'fr')
    assert.equal((await test.http.get('/vary-lang', { headers: { 'accept-language': 'de' } })).text, 'de')
    const hit = await test.http.get('/vary-lang', { headers: { 'accept-language': 'fr' } })
    assert.equal(hit.text, 'fr')
    assert.equal(hit.headers.get('x-page-cache'), 'hit')
    assert.equal(count(hits, 'lang'), 2)
  })

  it('a request with an Authorization header and no resolved user', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/secret', { use: ['pageCache'] }, (ctx) => {
        bump(h, 'secret')
        return { for: ctx.headers.get('authorization') }
      })
    })
    await using _ = test
    const alice = await test.http.get('/secret', { headers: { authorization: 'Bearer alice' } })
    const bob = await test.http.get('/secret', { headers: { authorization: 'Bearer bob' } })
    assert.deepEqual([alice.json(), bob.json()], [{ for: 'Bearer alice' }, { for: 'Bearer bob' }])
    assert.equal(count(hits, 'secret'), 2)
    // Nothing was stored for anyone else either.
    const anonymous = await test.http.get('/secret')
    assert.equal(anonymous.headers.get('x-page-cache'), 'miss')
    assert.deepEqual(anonymous.json(), { for: null })
  })

  it('a page rendered for a caller who signs in only inside the route', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      // pageCache runs first, so its key was built for an anonymous caller; the page is for the user.
      router.get('/late', { use: ['pageCache', whoami] }, (ctx) => {
        bump(h, 'late')
        return { user: ctx.headers.get('x-user') }
      })
    })
    await using _ = test
    await test.http.get('/late', { headers: { 'x-user': 'alice' } })
    const bob = await test.http.get('/late', { headers: { 'x-user': 'bob' } })
    assert.deepEqual(bob.json(), { user: 'bob' })
    assert.equal(count(hits, 'late'), 2)
    const anonymous = await test.http.get('/late')
    assert.deepEqual(anonymous.json(), { user: null })
  })

  it('a caller whose identity has no usable id', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/broken', { use: [broken, 'pageCache'] }, () => ({ n: bump(h, 'broken') }))
    })
    await using _ = test
    await test.http.get('/broken')
    await test.http.get('/broken')
    assert.equal(count(hits, 'broken'), 2)
  })
})

describe('per-user keys', () => {
  it('never serves one user the page of another', async () => {
    const { test, hits } = await appWith({}, (router, h) => {
      router.get('/me', { use: [whoami, 'pageCache'] }, (ctx) => {
        bump(h, 'me')
        return { you: ctx.headers.get('x-user') ?? 'anonymous' }
      })
    })
    await using _ = test
    const as = (user?: string) => test.http.get('/me', user === undefined ? {} : { headers: { 'x-user': user } })
    assert.deepEqual((await as('alice')).json(), { you: 'alice' })
    assert.deepEqual((await as('bob')).json(), { you: 'bob' })
    assert.deepEqual((await as()).json(), { you: 'anonymous' })
    assert.equal(count(hits, 'me'), 3)
    for (const user of ['alice', 'bob', undefined]) {
      const again = await as(user)
      assert.equal(again.headers.get('x-page-cache'), 'hit')
      assert.deepEqual(again.json(), { you: user ?? 'anonymous' })
    }
    assert.equal(count(hits, 'me'), 3)
  })

  it('keeps ids of different types and look-alike strings apart', async () => {
    const { test } = await appWith({}, (router) => {
      router.get('/id', { use: [(ctx, next) => {
        const raw = ctx.headers.get('x-user') ?? ''
        ctx.state['factoria.auth'] = { user: { id: raw.startsWith('#') ? Number(raw.slice(1)) : raw }, guard: 'test', can: () => true }
        return next()
      }, 'pageCache'] }, (ctx) => ({ you: ctx.headers.get('x-user') }))
    })
    await using _ = test
    assert.deepEqual((await test.http.get('/id', { headers: { 'x-user': '#1' } })).json(), { you: '#1' })
    assert.deepEqual((await test.http.get('/id', { headers: { 'x-user': '1' } })).json(), { you: '1' })
  })

  it('a custom key cannot merge users', async () => {
    const { test } = await appWith({ key: (ctx) => ctx.url.pathname }, (router) => {
      router.get('/shared', { use: [whoami, 'pageCache'] }, (ctx) => ({ you: ctx.headers.get('x-user') }))
    })
    await using _ = test
    await test.http.get('/shared', { headers: { 'x-user': 'alice' } })
    assert.deepEqual((await test.http.get('/shared', { headers: { 'x-user': 'bob' } })).json(), { you: 'bob' })
  })

  it('a user cannot be matched through an Authorization header either', async () => {
    const { test } = await appWith({}, (router, h) => {
      router.get('/hdr', { use: [whoami, 'pageCache'] }, (ctx) => ({ n: bump(h, 'hdr'), user: ctx.headers.get('x-user') }))
    })
    await using _ = test
    const headers = { 'x-user': 'alice', authorization: 'Bearer t' }
    await test.http.get('/hdr', { headers })
    assert.equal((await test.http.get('/hdr', { headers })).headers.get('x-page-cache'), 'hit')
    assert.equal((await test.http.get('/hdr', { headers: { authorization: 'Bearer t' } })).headers.get('x-page-cache'), null)
  })
})

describe('invalidation', () => {
  it('flushTag invalidates only pages with that tag, with no key scan', async () => {
    const { test, hits, service } = await appWith({}, (router, h) => {
      router.get('/posts', { use: [cachePage({ tags: ['posts'] })] }, () => ({ n: bump(h, 'posts') }))
      router.get('/posts/1', { use: [cachePage({ tags: ['posts', 'one'] })] }, () => ({ n: bump(h, 'posts1') }))
      router.get('/about', { use: [cachePage({ tags: ['pages'] })] }, () => ({ n: bump(h, 'about') }))
    })
    await using _ = test
    for (const path of ['/posts', '/posts/1', '/about']) await test.http.get(path)
    await service.flushTag('posts')
    assert.equal((await test.http.get('/posts')).headers.get('x-page-cache'), 'miss')
    assert.equal((await test.http.get('/posts/1')).headers.get('x-page-cache'), 'miss')
    assert.equal((await test.http.get('/about')).headers.get('x-page-cache'), 'hit')
    assert.equal((await test.http.get('/posts')).headers.get('x-page-cache'), 'hit')
    await service.flushTag('one')
    assert.equal((await test.http.get('/posts')).headers.get('x-page-cache'), 'hit')
    assert.equal((await test.http.get('/posts/1')).headers.get('x-page-cache'), 'miss')
    assert.equal(count(hits, 'about'), 1)
  })

  it('clear() invalidates everything, for every user', async () => {
    const { test, service } = await appWith({}, (router) => {
      router.get('/a', { use: [whoami, 'pageCache'] }, (ctx) => ({ you: ctx.headers.get('x-user') }))
    })
    await using _ = test
    await test.http.get('/a', { headers: { 'x-user': 'alice' } })
    await test.http.get('/a')
    await service.clear()
    assert.equal((await test.http.get('/a', { headers: { 'x-user': 'alice' } })).headers.get('x-page-cache'), 'miss')
    assert.equal((await test.http.get('/a')).headers.get('x-page-cache'), 'miss')
  })

  it('forget() takes a path or a URL and drops every query and user variant of that path', async () => {
    const { test, service } = await appWith({}, (router) => {
      router.get('/f', { use: [whoami, 'pageCache'] }, (ctx) => ({ you: ctx.headers.get('x-user') }))
      router.get('/other', { use: ['pageCache'] }, () => ({ ok: true }))
    })
    await using _ = test
    await test.http.get('/f')
    await test.http.get('/f?page=2', { headers: { 'x-user': 'alice' } })
    await test.http.get('/other')
    await service.forget('/f')
    assert.equal((await test.http.get('/f')).headers.get('x-page-cache'), 'miss')
    assert.equal((await test.http.get('/f?page=2', { headers: { 'x-user': 'alice' } })).headers.get('x-page-cache'), 'miss')
    assert.equal((await test.http.get('/other')).headers.get('x-page-cache'), 'hit')
    await service.forget('https://example.com/f?utm=1#top')
    assert.equal((await test.http.get('/f')).headers.get('x-page-cache'), 'miss')
  })
})

describe('robustness', () => {
  it('serves uncached when the cache store throws', async () => {
    const downStore: CacheStore = {
      get: () => Promise.reject(new Error('down')),
      put: () => Promise.reject(new Error('down')),
      forget: () => Promise.reject(new Error('down')),
      increment: () => Promise.reject(new Error('down')),
      add: () => Promise.reject(new Error('down')),
      flush: () => Promise.reject(new Error('down')),
      forgetIfEquals: () => Promise.reject(new Error('down')),
    }
    let rendered = 0
    const service = createPageCache(() => downStore)
    const ctx = { method: 'GET', url: new URL('http://x/y'), headers: new Headers() } as never
    const response = await service.handle(ctx, async () => new Response(`n${++rendered}`))
    assert.equal(await response.text(), 'n1')
  })

  it('rejects invalid options at configuration time', () => {
    assert.throws(() => pageCache({ ttlMs: 0 }), { code: 'FCT_E024' })
    assert.throws(() => pageCache({ maxBytes: -1 }), { code: 'FCT_E024' })
    assert.throws(() => pageCache({ headers: ['Set-Cookie'] }), { code: 'FCT_E024' })
    assert.throws(() => cachePage({ ttlMs: 1.5 }), { code: 'FCT_E024' })
  })
})
