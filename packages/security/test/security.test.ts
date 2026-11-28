import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cache, createMemoryStore, defineCacheConfig, memoryStore } from '@factoria-js/cache'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { CSRF_COOKIE, cors, csrf, csrfToken, rateLimit, rateLimitKey, security } from '../src/index.ts'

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
  it('uses the first X-Forwarded-For hop only when http({ trustProxy }) trusts the peer', async () => {
    await using test = await createTestApp({
      plugins: [http({ trustProxy: ['10.0.0.9'] }), cache(store()), security({ rateLimit: { limit: 1, windowMs: 60_000 } })],
      routes: (router) => router.get('/limited', { use: ['rateLimit'] }, () => ({ ok: true })),
    })
    const viaProxy = (forwarded: string) => test.http.get('/limited', { remoteAddress: '10.0.0.9', headers: { 'x-forwarded-for': forwarded } })
    ;(await viaProxy('1.1.1.1')).assertStatus(200)
    ;(await viaProxy('2.2.2.2')).assertStatus(200)
    ;(await viaProxy('1.1.1.1, 9.9.9.9')).assertProblem(429)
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
