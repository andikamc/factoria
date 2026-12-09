import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cache, createMemoryStore, defineCacheConfig, memoryStore } from '@factoria-js/cache'
import { FactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { CSRF_COOKIE, cors, corsErrorHeaders, corsPreflight, csrf, csrfToken, rateLimit, rateLimitKey, security } from '../src/index.ts'
import type { CorsOptions } from '../src/index.ts'

const store = () => defineCacheConfig({ default: 'm', stores: { m: memoryStore() } })

async function appWith(options: Parameters<typeof security>[0], withCache = false) {
  return createTestApp({
    plugins: [http(), ...(withCache ? [cache(store())] : []), security(options)],
    routes: (router) => {
      router.get('/page', { use: ['csrf'] }, (ctx) => ({ token: csrfToken(ctx) }))
      router.post('/submit', { use: ['csrf'] }, () => ({ ok: true }))
      router.get('/api', { use: ['cors'] }, () => ({ ok: true }))
      router.post('/api', { use: ['cors'] }, () => ({ ok: true }))
      if (withCache) router.get('/limited', { use: ['rateLimit'] }, () => ({ ok: true }))
    },
  })
}

describe('csrf', () => {
  it('rejects a cross-site POST with 403 FCT_E091', async () => {
    await using test = await appWith({})
    const response = await test.http.post('/submit', { headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }, json: {} })
    response.assertProblem(403, 'FCT_E091')
    assert.match(response.headers.get('vary') ?? '', /Sec-Fetch-Site/)
  })

  it('allows same-origin and direct (none) POSTs and sets Vary', async () => {
    await using test = await appWith({})
    for (const site of ['same-origin', 'none']) {
      const response = await test.http.post('/submit', { headers: { 'sec-fetch-site': site }, json: {} })
      response.assertStatus(200)
      assert.match(response.headers.get('vary') ?? '', /Sec-Fetch-Site, Origin/)
    }
  })

  it('lets safe methods through even cross-site', async () => {
    await using test = await appWith({})
    ;(await test.http.get('/page', { headers: { 'sec-fetch-site': 'cross-site' } })).assertStatus(200)
  })

  it('falls back to Origin, honouring trustedOrigins and allowOrigins', async () => {
    await using test = await appWith({ csrf: { trustedOrigins: ['https://app.example'], allowOrigins: ['https://front.example'] } })
    const origin = new URL(test.app.container.has('http.config') ? 'http://localhost' : 'http://localhost').origin
    ;(await test.http.post('/submit', { headers: { origin: 'https://other.example' }, json: {} })).assertProblem(403, 'FCT_E091')
    ;(await test.http.post('/submit', { headers: { origin: 'https://app.example' }, json: {} })).assertStatus(200)
    ;(await test.http.post('/submit', { headers: { origin: 'https://front.example' }, json: {} })).assertStatus(200)
    ;(await test.http.post('/submit', { headers: { 'sec-fetch-site': 'same-site', origin: 'https://front.example' }, json: {} })).assertStatus(200)
    ;(await test.http.post('/submit', { headers: { 'sec-fetch-site': 'same-site', origin }, json: {} })).assertProblem(403, 'FCT_E091')
  })

  it('log mode lets the request through and logs it', async () => {
    await using test = await appWith({ csrf: { mode: 'log' } })
    const response = await test.http.post('/submit', { headers: { 'sec-fetch-site': 'cross-site' }, json: {} })
    response.assertStatus(200)
    const warnings = test.logs.find('warn', 'csrf')
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]?.reason, 'sec-fetch-site-cross-site')
  })

  it('api: true rejects simple content types on POST but accepts JSON', async () => {
    await using test = await appWith({ csrf: { api: true } })
    const same = { 'sec-fetch-site': 'same-origin' }
    ;(await test.http.post('/submit', { headers: { ...same, 'content-type': 'text/plain' }, body: 'x' })).assertProblem(403, 'FCT_E091')
    ;(await test.http.post('/submit', { headers: { ...same, 'content-type': 'multipart/form-data; boundary=x' }, body: 'x' })).assertProblem(403, 'FCT_E091')
    ;(await test.http.post('/submit', { headers: same, form: { a: '1' } })).assertProblem(403, 'FCT_E091')
    ;(await test.http.post('/submit', { headers: same, json: { a: 1 } })).assertStatus(200)
  })

  it('form token round trip: header and _csrf field; wrong or missing token rejected', async () => {
    await using test = await appWith({ csrf: { secret: 'test-secret' } })
    const page = await test.http.get('/page')
    const cookie = /__Host-fct-csrf=([^;]+); Path=\/; Secure; HttpOnly; SameSite=Lax/.exec(page.headers.get('set-cookie') ?? '')
    assert.ok(cookie, 'cookie is set with the required attributes')
    const token = page.json<{ token: string }>().token
    const headers = { cookie: `${CSRF_COOKIE}=${cookie[1]}` }

    ;(await test.http.post('/submit', { headers: { ...headers, 'x-csrf-token': token }, json: {} })).assertStatus(200)
    ;(await test.http.post('/submit', { headers, form: { _csrf: token, name: 'a' } })).assertStatus(200)
    ;(await test.http.post('/submit', { headers: { ...headers, 'x-csrf-token': `${token}x` }, json: {} })).assertProblem(403, 'FCT_E091')
    ;(await test.http.post('/submit', { headers, json: {} })).assertProblem(403, 'FCT_E091')
    ;(await test.http.post('/submit', { json: {}, headers: { 'x-csrf-token': token } })).assertProblem(403, 'FCT_E091')
    // A token made for another browser value does not verify.
    const other = await test.http.get('/page')
    const otherCookie = /__Host-fct-csrf=([^;]+)/.exec(other.headers.get('set-cookie') ?? '')
    assert.notEqual(otherCookie?.[1], cookie[1])
    ;(await test.http.post('/submit', { headers: { cookie: `${CSRF_COOKIE}=${otherCookie?.[1]}`, 'x-csrf-token': token }, json: {} })).assertProblem(403, 'FCT_E091')
  })

  it('does not set a cookie when no token was asked for', async () => {
    await using test = await appWith({})
    const response = await test.http.post('/submit', { headers: { 'sec-fetch-site': 'same-origin' }, json: {} })
    assert.equal(response.headers.get('set-cookie'), null)
  })
})

const defaultListPreflight = (method: string) => ({ method: 'OPTIONS', headers: new Headers({ origin: 'https://app.example', 'access-control-request-method': method }) })

describe('cors', () => {
  const policy = { origins: ['https://app.example'], credentials: true, exposeHeaders: ['x-total'] }

  it('gives an allowed origin the CORS headers and Vary: Origin', async () => {
    await using test = await appWith({ cors: policy })
    const response = await test.http.get('/api', { headers: { origin: 'https://app.example' } })
    response.assertHeader('access-control-allow-origin', 'https://app.example')
    response.assertHeader('access-control-allow-credentials', 'true')
    response.assertHeader('access-control-expose-headers', 'x-total')
    assert.match(response.headers.get('vary') ?? '', /Origin/)
  })

  it('gives a disallowed origin no CORS header at all', async () => {
    await using test = await appWith({ cors: policy })
    const response = await test.http.get('/api', { headers: { origin: 'https://evil.example' } })
    response.assertStatus(200)
    assert.deepEqual([...response.headers.keys()].filter((name) => name.startsWith('access-control-')), [])
    const preflight = await test.http.request('OPTIONS', '/api', { headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } })
    assert.deepEqual([...preflight.headers.keys()].filter((name) => name.startsWith('access-control-')), [])
    assert.notEqual(preflight.status, 204)
  })

  it('answers a preflight with 204 and the allow headers', async () => {
    await using test = await appWith({ cors: { ...policy, methods: ['GET', 'POST'], maxAge: 99 } })
    const response = await test.http.request('OPTIONS', '/api', {
      headers: { origin: 'https://app.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, x-token' },
    })
    response.assertStatus(204)
    response.assertHeader('access-control-allow-origin', 'https://app.example')
    response.assertHeader('access-control-allow-methods', 'GET, POST')
    response.assertHeader('access-control-allow-headers', 'content-type, x-token')
    response.assertHeader('access-control-max-age', '99')
  })

  it('throws at plugin creation for * with credentials', () => {
    assert.throws(() => security({ cors: { origins: ['*'], credentials: true } }), /credentials/)
    assert.throws(() => cors({ origins: ['*'], credentials: true }), /credentials/)
    assert.doesNotThrow(() => cors({ origins: ['*'] }))
  })

  it('a wildcard without credentials answers *', async () => {
    await using test = await appWith({ cors: { origins: ['*'] } })
    ;(await test.http.get('/api', { headers: { origin: 'https://any.example' } })).assertHeader('access-control-allow-origin', '*')
  })

  describe('originSuffixes', () => {
    const suffixed = { origins: [], originSuffixes: ['factoria.id'], credentials: true }

    it('echoes an https origin matching the suffix exactly or as a subdomain, with Vary: Origin', async () => {
      await using test = await appWith({ cors: suffixed })
      for (const origin of ['https://factoria.id', 'https://app.factoria.id']) {
        const response = await test.http.get('/api', { headers: { origin } })
        response.assertHeader('access-control-allow-origin', origin)
        response.assertHeader('access-control-allow-credentials', 'true')
        assert.match(response.headers.get('vary') ?? '', /Origin/)
      }
    })

    it('refuses an http origin, a look-alike host, an origin with a path or trailing slash, and null', async () => {
      await using test = await appWith({ cors: suffixed })
      // URL.origin lower-cases the host, so an upper-case header is not an exact match and is refused.
      for (const origin of ['http://app.factoria.id', 'https://evilfactoria.id', 'https://app.factoria.id/', 'https://app.factoria.id/x', 'https://A.Factoria.ID', 'null']) {
        const response = await test.http.get('/api', { headers: { origin } })
        assert.equal(response.headers.get('access-control-allow-origin'), null, origin)
      }
    })

    it('answers a preflight from a suffix match with 204 and the echoed origin', async () => {
      await using test = await appWith({ cors: { origins: [], originSuffixes: ['factoria.id'], methods: ['POST'] } })
      const response = await test.http.request('OPTIONS', '/api', { headers: { origin: 'https://files.factoria.id', 'access-control-request-method': 'POST' } })
      response.assertStatus(204)
      response.assertHeader('access-control-allow-origin', 'https://files.factoria.id')
    })

    it('throws FCT_E024 for a suffix with a scheme, slash, star, port, leading dot or whitespace', () => {
      for (const suffix of ['https://factoria.id', 'factoria.id/', '*.factoria.id', '.factoria.id', 'factoria.id:443', ' factoria.id', '']) {
        assert.throws(() => cors({ origins: [], originSuffixes: [suffix] }), (error: { code?: string }) => error.code === 'FCT_E024', suffix)
      }
      assert.doesNotThrow(() => cors({ origins: [], originSuffixes: ['factoria.id', 'app.example.co.uk'] }))
    })
  })

  describe('paths', () => {
    const scoped = { origins: ['https://app.example'], paths: ['/files'] }

    it('answers a preflight on a listed path and not on another path', () => {
      const preflight = corsPreflight(scoped)
      const headers = new Headers({ origin: 'https://app.example', 'access-control-request-method': 'POST' })
      assert.equal(preflight({ method: 'OPTIONS', headers, url: new URL('https://api.example/files') })?.status, 204)
      assert.equal(preflight({ method: 'OPTIONS', headers, url: new URL('https://api.example/other') }), undefined)
      assert.equal(preflight({ method: 'OPTIONS', headers }), undefined)
    })

    it('does not scope the cors() middleware, which is attached per route', async () => {
      const middleware = cors({ origins: ['https://app.example'], paths: ['/files'] })
      const headers = new Headers({ origin: 'https://app.example', 'access-control-request-method': 'POST' })
      const response = await middleware({ method: 'OPTIONS', headers, url: new URL('http://x/other') } as never, () => Promise.resolve(new Response('routed')))
      assert.equal(response.status, 204)
    })
  })

  describe('rejectUnlistedMethods', () => {
    it('answers a listed method, in any case, and refuses an unlisted one with no CORS header', async () => {
      await using test = await appWith({ cors: { origins: ['https://app.example'], methods: ['POST'], rejectUnlistedMethods: true } })
      const preflight = (method: string) => test.http.request('OPTIONS', '/api', { headers: { origin: 'https://app.example', 'access-control-request-method': method } })
      ;(await preflight('POST')).assertStatus(204)
      ;(await preflight('post')).assertStatus(204)
      const refused = await preflight('DELETE')
      assert.notEqual(refused.status, 204)
      assert.deepEqual([...refused.headers.keys()].filter((name) => name.startsWith('access-control-')), [])
    })

    it('uses the default method list when methods is absent', () => {
      const preflight = corsPreflight({ origins: ['https://app.example'], rejectUnlistedMethods: true })
      assert.equal(preflight(defaultListPreflight('DELETE'))?.status, 204)
      assert.equal(preflight(defaultListPreflight('CONNECT')), undefined)
    })
  })
})

const denied = async () => {
  throw new FactoriaError('FCT_E093', 'Sign in first.')
}
const throwsPlain = async () => {
  throw new Error('boom')
}

// A guard after `cors` throws, so the middleware never gets to add its headers.
function errorApp(corsOptions: CorsOptions) {
  return createTestApp({
    plugins: [http(), security({ cors: corsOptions })],
    routes: (router) => {
      router.get('/guarded', { use: ['cors', denied] }, () => ({ ok: true }))
      router.post('/guarded', { use: ['cors', denied] }, () => ({ ok: true }))
      router.get('/boom', { use: ['cors', throwsPlain] }, () => ({ ok: true }))
      router.get('/preset', () => new Response('no', { status: 401, headers: { 'access-control-allow-origin': 'https://other.example' } }))
    },
  })
}

describe('cors applyOnError', () => {
  const policy = { origins: ['https://app.example'], credentials: true, exposeHeaders: ['x-total'], applyOnError: true }

  it('gives a 401 thrown by a guard the CORS headers and Vary: Origin', async () => {
    await using test = await errorApp(policy)
    const response = await test.http.get('/guarded', { headers: { origin: 'https://app.example' } })
    response.assertProblem(401, 'FCT_E093')
    response.assertHeader('access-control-allow-origin', 'https://app.example')
    response.assertHeader('access-control-allow-credentials', 'true')
    response.assertHeader('access-control-expose-headers', 'x-total')
    assert.match(response.headers.get('vary') ?? '', /Origin/)
  })

  it('without applyOnError the guard error gets no CORS header (the old behaviour)', async () => {
    await using test = await errorApp({ origins: ['https://app.example'] })
    const response = await test.http.get('/guarded', { headers: { origin: 'https://app.example' } })
    response.assertProblem(401, 'FCT_E093')
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  })

  it('gives a disallowed origin only Vary: Origin, no Access-Control-* header', async () => {
    await using test = await errorApp(policy)
    const response = await test.http.get('/guarded', { headers: { origin: 'https://evil.example' } })
    response.assertProblem(401, 'FCT_E093')
    assert.deepEqual([...response.headers.keys()].filter((name) => name.startsWith('access-control-')), [])
    assert.match(response.headers.get('vary') ?? '', /Origin/)
  })

  it('gives a thrown 500 the CORS headers too', async () => {
    await using test = await errorApp(policy)
    const response = await test.http.get('/boom', { headers: { origin: 'https://app.example' } })
    response.assertStatus(500)
    response.assertHeader('access-control-allow-origin', 'https://app.example')
  })

  it('leaves an existing Access-Control-Allow-Origin on the error response as it is', async () => {
    await using test = await errorApp(policy)
    const response = await test.http.get('/preset', { headers: { origin: 'https://app.example' } })
    response.assertStatus(401)
    response.assertHeader('access-control-allow-origin', 'https://other.example')
  })

  it('honours paths: only the listed pathname gets the headers', async () => {
    await using test = await errorApp({ ...policy, paths: ['/guarded'] })
    const listed = await test.http.get('/guarded', { headers: { origin: 'https://app.example' } })
    listed.assertHeader('access-control-allow-origin', 'https://app.example')
    const other = await test.http.get('/boom', { headers: { origin: 'https://app.example' } })
    assert.equal(other.headers.get('access-control-allow-origin'), null)
  })

  it('honours rejectUnlistedMethods: an unlisted method gets no headers, a listed one does', async () => {
    await using test = await errorApp({ ...policy, methods: ['GET'], rejectUnlistedMethods: true })
    const refused = await test.http.request('POST', '/guarded', { headers: { origin: 'https://app.example' } })
    refused.assertProblem(401, 'FCT_E093')
    assert.equal(refused.headers.get('access-control-allow-origin'), null)
    const listed = await test.http.get('/guarded', { headers: { origin: 'https://app.example' } })
    listed.assertHeader('access-control-allow-origin', 'https://app.example')
  })

  it('works with originSuffixes and echoes the matched origin', async () => {
    await using test = await errorApp({ origins: [], originSuffixes: ['factoria.id'], applyOnError: true })
    const response = await test.http.get('/guarded', { headers: { origin: 'https://files.factoria.id' } })
    response.assertProblem(401, 'FCT_E093')
    response.assertHeader('access-control-allow-origin', 'https://files.factoria.id')
  })

  it('returns a response below 400 and a preflight unchanged', () => {
    const filter = corsErrorHeaders(policy)
    const headers = new Headers({ origin: 'https://app.example' })
    const ok = new Response('ok', { status: 200 })
    assert.equal(filter(ok, { method: 'GET', headers, url: new URL('http://x/guarded') } as never), ok)
    const preflight = new Response(null, { status: 405 })
    const preflightHeaders = new Headers({ origin: 'https://app.example', 'access-control-request-method': 'POST' })
    assert.equal(filter(preflight, { method: 'OPTIONS', headers: preflightHeaders, url: new URL('http://x/guarded') } as never), preflight)
  })
})

describe('rateLimit', () => {
  it('answers the 11th request in a 10-per-minute window with 429 and Retry-After', async () => {
    await using test = await appWith({ rateLimit: { limit: 10, windowMs: 60_000 } }, true)
    for (let index = 0; index < 10; index++) (await test.http.get('/limited')).assertStatus(200)
    const response = await test.http.get('/limited')
    response.assertProblem(429, 'FCT_E092')
    const retry = Number(response.headers.get('retry-after'))
    assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 60, `Retry-After ${retry}`)
    assert.equal(response.headers.get('ratelimit'), null)
  })

  it('keys by client: one client exhausting its quota does not block another', async () => {
    await using test = await appWith({ rateLimit: { limit: 1, windowMs: 60_000 } }, true)
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.1' })).assertStatus(200)
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.1' })).assertProblem(429)
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.2' })).assertStatus(200)
    // A client cannot choose its bucket with X-Forwarded-For unless the peer is a trusted proxy.
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.1', headers: { 'x-forwarded-for': '7.7.7.7' } })).assertProblem(429)
  })

  it('sends RateLimit headers only behind experimentalHeaders', async () => {
    await using test = await appWith({ rateLimit: { limit: 2, windowMs: 60_000, experimentalHeaders: true } }, true)
    const first = await test.http.get('/limited')
    assert.match(first.headers.get('ratelimit') ?? '', /r=1/)
    assert.match(first.headers.get('ratelimit-policy') ?? '', /q=2;w=60/)
    await test.http.get('/limited')
    const blocked = await test.http.get('/limited')
    blocked.assertStatus(429)
    assert.ok(blocked.headers.get('ratelimit'))
  })

  it('renders the 429 with the route group errorFormat and keeps Retry-After', async () => {
    await using test = await createTestApp({
      plugins: [http(), cache(store()), security({ rateLimit: { limit: 1, windowMs: 60_000 } })],
      routes: (router) =>
        router.group({ errorFormat: (problem) => ({ ...problem, title: 'Slow down', custom: true }) }, (group) =>
          group.get('/limited', { use: ['rateLimit'] }, () => ({ ok: true })),
        ),
    })
    ;(await test.http.get('/limited')).assertStatus(200)
    const response = await test.http.get('/limited')
    response.assertStatus(429)
    assert.ok(Number(response.headers.get('retry-after')) >= 1)
    assert.equal(((await response.json()) as { title: string }).title, 'Slow down')
  })

  it('requires the cache plugin when rateLimit is used', async () => {
    await assert.rejects(createTestApp({ plugins: [http(), security({ rateLimit: { limit: 1, windowMs: 1000 } })] }), { code: 'FCT_E020' })
    await using ok = await createTestApp({ plugins: [http(), security({ cors: { origins: [] } })] })
    assert.ok(ok.app)
  })

  it('fails open and logs when the store throws; validates options', async () => {
    const warnings: string[] = []
    const broken = createMemoryStore()
    broken.increment = () => Promise.reject(new Error('down'))
    const middleware = rateLimit({ limit: 1, windowMs: 1000, cache: broken, logger: { warn: (message: string) => warnings.push(message) } as never })
    const response = await middleware({ headers: new Headers() } as never, () => Promise.resolve(new Response('ok')))
    assert.equal(await response.text(), 'ok')
    assert.equal(warnings.length, 1)
    assert.throws(() => rateLimit({ limit: 0, windowMs: 1000, cache: broken }), /positive integers/)
    assert.throws(() => rateLimit({ limit: 1, windowMs: 1000 }), /cache/)
  })

  it('csrf() works standalone as a route middleware function', async () => {
    const guard = csrf({ secret: 's' })
    const response = await guard(
      { method: 'POST', headers: new Headers({ 'sec-fetch-site': 'cross-site' }), url: new URL('http://x/'), state: {}, requestId: 'r' } as never,
      () => Promise.resolve(new Response('no')),
    )
    assert.equal(response.status, 403)
  })
})

describe('rateLimit behind a trusted proxy', () => {
  it('keys by the right-most untrusted X-Forwarded-For hop, so a client-supplied hop cannot dodge the limit', async () => {
    await using test = await createTestApp({
      plugins: [http({ trustProxy: ['10.0.0.9'] }), cache(store()), security({ rateLimit: { limit: 1, windowMs: 60_000 } })],
      routes: (router) => router.get('/limited', { use: ['rateLimit'] }, () => ({ ok: true })),
    })
    const viaProxy = (forwarded: string) => test.http.get('/limited', { remoteAddress: '10.0.0.9', headers: { 'x-forwarded-for': forwarded } })
    ;(await viaProxy('1.1.1.1')).assertStatus(200)
    ;(await viaProxy('2.2.2.2')).assertStatus(200)
    // The proxy appends the real client (1.1.1.1); a spoofed leading hop does not give it a fresh bucket.
    ;(await viaProxy('9.9.9.9, 1.1.1.1')).assertProblem(429)
  })
})

describe('rateLimitKey.headerOrIp', () => {
  it('keys by SHA-256 digest of the first present header, else client IP, and never stores raw credentials', async () => {
    const seenKeys: string[] = []
    const backing = createMemoryStore()
    const recording = {
      ...backing,
      increment: (key: string, by?: number, ttlMs?: number) => {
        seenKeys.push(key)
        return backing.increment(key, by, ttlMs)
      },
    }

    const keyFn = rateLimitKey.headerOrIp(['x-api-key', 'authorization'])
    const secretA = 'fct_secret_token_alpha'
    const secretB = 'Bearer secret_token_beta'
    const digestA = createHash('sha256').update(secretA).digest('hex')
    const digestB = createHash('sha256').update(secretB).digest('hex')

    assert.equal(keyFn({ headers: new Headers({ 'x-api-key': secretA, authorization: secretB }), clientIp: '10.0.0.1' } as never), `header:${digestA}`)
    assert.equal(keyFn({ headers: new Headers({ 'x-api-key': '   ', authorization: secretB }), clientIp: '10.0.0.1' } as never), `header:${digestB}`)
    assert.equal(keyFn({ headers: new Headers(), clientIp: '10.0.0.1' } as never), '10.0.0.1')
    assert.equal(keyFn({ headers: new Headers(), clientIp: undefined } as never), 'local')

    await using test = await createTestApp({
      plugins: [http()],
      routes: (router) => {
        router.get(
          '/limited',
          { use: [rateLimit({ limit: 1, windowMs: 60_000, cache: recording, key: keyFn })] },
          () => ({ ok: true }),
        )
      },
    })

    // Different credentials from the same IP get independent buckets; missing credential falls back to IP.
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.5', headers: { 'x-api-key': secretA } })).assertStatus(200)
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.5', headers: { 'x-api-key': secretA } })).assertProblem(429, 'FCT_E092')
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.5', headers: { authorization: secretB } })).assertStatus(200)
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.5' })).assertStatus(200)
    ;(await test.http.get('/limited', { remoteAddress: '10.0.0.5' })).assertProblem(429, 'FCT_E092')

    const joined = seenKeys.join('\n')
    assert.equal(joined.includes(secretA), false)
    assert.equal(joined.includes(secretB), false)
    assert.equal(joined.includes(digestA), true)
    assert.equal(joined.includes(digestB), true)
  })
})
