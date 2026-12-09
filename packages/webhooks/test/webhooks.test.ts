import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { test } from 'node:test'
import { cache, createMemoryStore, memoryStore, defineCacheConfig } from '@factoria-js/cache'
import { FactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createHttpClient } from '@factoria-js/http-client'
import { createTestApp } from '@factoria-js/testing'
import { sendWebhook, standardSignature, verifyDelivery, webhookEvent, webhookReceiver } from '../src/index.ts'
import type { WebhookEvent, WebhookReceiverOptions } from '../src/index.ts'

const SECRET = `whsec_${Buffer.from('super-secret-key-material-0123456789').toString('base64')}`
const NOW = new Date('2026-11-04T07:00:00Z')
const nowSeconds = Math.floor(NOW.getTime() / 1000)
const publicResolver = async () => [{ address: '93.184.216.34', family: 4 as const }]
const BODY = JSON.stringify({ type: 'invoice.paid', data: { id: 'inv_1', amount: 1250001 } })

function standardHeaders(id: string, body = BODY, timestamp = nowSeconds, secret = SECRET): Record<string, string> {
  return { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': standardSignature(secret, id, timestamp, body) }
}

function rejection(run: () => unknown): FactoriaError {
  try {
    run()
  } catch (error) {
    assert.ok(error instanceof FactoriaError)
    assert.equal(error.code, 'FCT_E108')
    assert.equal(error.status, 401)
    return error
  }
  assert.fail('expected FCT_E108')
}

// ── drivers ─────────────────────────────────────────────────────────────────────────────────────
test('standard: accepts a valid signature, one of several signatures, and a rotated secret', () => {
  const id = 'msg_1'
  const good = standardHeaders(id)
  const event = verifyDelivery({ driver: 'standard', secret: SECRET, headers: new Headers(good), rawBody: BODY, now: () => NOW })
  assert.equal(event.id, id)
  assert.deepEqual(event.payload, { type: 'invoice.paid', data: { id: 'inv_1', amount: 1250001 } })

  const multi = { ...good, 'webhook-signature': `v1,${Buffer.from('nope').toString('base64')} ${good['webhook-signature']} v2,ignored` }
  assert.equal(verifyDelivery({ driver: 'standard', secret: SECRET, headers: new Headers(multi), rawBody: BODY, now: () => NOW }).id, id)

  const other = `whsec_${Buffer.from('another-key').toString('base64')}`
  assert.equal(verifyDelivery({ driver: 'standard', secret: [other, SECRET], headers: new Headers(good), rawBody: BODY, now: () => NOW }).id, id)
})

test('standard: matches an independently computed HMAC (id.timestamp.body, base64)', () => {
  const key = Buffer.from('super-secret-key-material-0123456789')
  const expected = `v1,${createHmac('sha256', key).update(`msg_2.${nowSeconds}.${BODY}`).digest('base64')}`
  assert.equal(standardSignature(SECRET, 'msg_2', nowSeconds, BODY), expected)
})

test('standard: rejects forged, tampered, stale, future and incomplete deliveries', () => {
  const headers = (extra: Record<string, string> = {}, drop: string[] = []) => {
    const h = new Headers({ ...standardHeaders('msg_3'), ...extra })
    for (const name of drop) h.delete(name)
    return h
  }
  const check = (h: Headers, body = BODY) => rejection(() => verifyDelivery({ driver: 'standard', secret: SECRET, headers: h, rawBody: body, now: () => NOW }))
  check(headers({ 'webhook-signature': standardSignature(`whsec_${Buffer.from('wrong').toString('base64')}`, 'msg_3', nowSeconds, BODY) }))
  check(headers(), `${BODY} `) // body changed after signing
  check(headers({ 'webhook-id': 'msg_other' })) // id swapped
  check(new Headers(standardHeaders('msg_3', BODY, nowSeconds - 301))) // too old
  check(new Headers(standardHeaders('msg_3', BODY, nowSeconds + 301))) // too far ahead
  check(headers({ 'webhook-timestamp': 'abc' }))
  check(headers({}, ['webhook-signature']))
  check(headers({}, ['webhook-id']))
  check(headers({ 'webhook-signature': '' }))
  // The edge of the window is still accepted.
  assert.equal(verifyDelivery({ driver: 'standard', secret: SECRET, headers: new Headers(standardHeaders('msg_4', BODY, nowSeconds - 300)), rawBody: BODY, now: () => NOW }).id, 'msg_4')
  // The reason is for logs only.
  assert.equal(check(headers({}, ['webhook-id'])).message, 'The webhook delivery was rejected.')
})

test('standard: verifies the raw bytes, not a re-encoded string', () => {
  const bytes = Uint8Array.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]) // invalid UTF-8 inside a JSON string
  const headers = new Headers(standardHeaders('msg_bin', bytes as unknown as string))
  assert.equal(verifyDelivery({ driver: 'standard', secret: SECRET, headers, rawBody: bytes, now: () => NOW }).id, 'msg_bin')
})

const githubHeaders = (signature: string) => new Headers({ 'x-hub-signature-256': signature, 'x-github-delivery': 'gh-1' })

test('github: X-Hub-Signature-256 over the raw body', () => {
  const secret = 'gh-secret'
  const sign = (body: string, key = secret) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`
  assert.equal(verifyDelivery({ driver: 'github', secret, headers: githubHeaders(sign(BODY)), rawBody: BODY }).id, `github:${createHash('sha256').update(BODY).digest('hex')}`)
  rejection(() => verifyDelivery({ driver: 'github', secret, headers: githubHeaders(sign(BODY, 'other')), rawBody: BODY }))
  rejection(() => verifyDelivery({ driver: 'github', secret, headers: githubHeaders(sign(BODY)), rawBody: `${BODY}x` }))
  rejection(() => verifyDelivery({ driver: 'github', secret, headers: githubHeaders('sha256=zz'), rawBody: BODY }))
  rejection(() => verifyDelivery({ driver: 'github', secret, headers: githubHeaders(sign(BODY).replace('sha256=', 'sha1=')), rawBody: BODY }))
  rejection(() => verifyDelivery({ driver: 'github', secret, headers: new Headers({ 'x-github-delivery': 'gh-1' }), rawBody: BODY }))
})

test('an empty signing secret verifies nothing (an HMAC with an empty key is public)', () => {
  const forged = `sha256=${createHmac('sha256', '').update(BODY).digest('hex')}`
  rejection(() => verifyDelivery({ driver: 'github', secret: '', headers: new Headers({ 'x-hub-signature-256': forged, 'x-github-delivery': 'gh-empty' }), rawBody: BODY }))
  rejection(() => verifyDelivery({ driver: 'standard', secret: '', headers: new Headers(standardHeaders('msg_empty', BODY, nowSeconds, '')), rawBody: BODY, now: () => NOW }))
  rejection(() => verifyDelivery({ driver: 'standard', secret: ['', SECRET], headers: new Headers(standardHeaders('msg_empty', BODY, nowSeconds, '')), rawBody: BODY, now: () => NOW }))
})

test('stripe: t= and v1= with the timestamp window', () => {
  const secret = 'whsec_stripe'
  const body = JSON.stringify({ id: 'evt_1', type: 'charge.succeeded' })
  const header = (timestamp: number, key = secret, extra = '') => `t=${timestamp},v1=${createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex')}${extra}`
  const verify = (value: string, text = body) => verifyDelivery({ driver: 'stripe', secret, headers: new Headers({ 'stripe-signature': value }), rawBody: text, now: () => NOW })
  assert.equal(verify(header(nowSeconds)).id, 'evt_1')
  assert.equal(verify(header(nowSeconds, secret, ',v1=deadbeef')).id, 'evt_1') // several v1 entries
  assert.equal(verify(`v0=ignored,${header(nowSeconds)}`).id, 'evt_1')
  rejection(() => verify(header(nowSeconds, 'other')))
  rejection(() => verify(header(nowSeconds), `${body} `))
  rejection(() => verify(header(nowSeconds - 301)))
  rejection(() => verify('v1=abc'))
  rejection(() => verify(`t=${nowSeconds}`))
  // A valid signature on an old timestamp cannot be re-dated.
  rejection(() => verify(header(nowSeconds - 1000).replace(/t=\d+/, `t=${nowSeconds}`)))
})

test('midtrans: signature_key = SHA512(order_id + status_code + gross_amount + serverKey)', () => {
  const serverKey = 'SB-Mid-server-xxxx'
  const make = (override: Record<string, unknown> = {}) => {
    const fields = { order_id: 'ORDER-101', status_code: '200', gross_amount: '10000.00', transaction_id: 'tx-1', transaction_status: 'settlement', ...override }
    const signature = createHash('sha512').update(`ORDER-101${'200'}${'10000.00'}${serverKey}`).digest('hex')
    return JSON.stringify({ ...fields, signature_key: signature })
  }
  const verify = (body: string, secret = serverKey) => verifyDelivery({ driver: 'midtrans', secret, headers: new Headers(), rawBody: body })
  assert.equal(verify(make()).id, 'ORDER-101:tx-1:settlement')
  rejection(() => verify(make({ gross_amount: '1.00' }))) // amount changed after signing
  rejection(() => verify(make({ order_id: 'ORDER-102' })))
  rejection(() => verify(make(), 'another-key'))
  rejection(() => verify('not json'))
  rejection(() => verify(JSON.stringify({ order_id: 'A' })))
  rejection(() => verify(JSON.stringify({ order_id: 'ORDER-101', status_code: 200, gross_amount: '10000.00', signature_key: 'x' }))) // number instead of string
})

// ── middleware: forged and replayed deliveries ──────────────────────────────────────────────────
async function receiverApp(options: Omit<WebhookReceiverOptions, 'cache'> & { withCache?: boolean }, handled: WebhookEvent[]) {
  const store = createMemoryStore()
  const { withCache, ...rest } = options
  return createTestApp({
    plugins: [http(), cache(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } }))],
    routes: (router) => {
      router.post('/hooks', { use: [webhookReceiver({ ...rest, ...(withCache === false ? {} : { cache: store }), now: () => NOW })] }, (ctx) => {
        handled.push(webhookEvent(ctx))
        return { ok: true }
      })
    },
  })
}

test('a forged delivery gets 401 FCT_E108 without a reason and is not processed', async () => {
  const handled: WebhookEvent[] = []
  await using app = await receiverApp({ driver: 'standard', secret: SECRET }, handled)
  const forged = await app.http.post('/hooks', {
    headers: standardHeaders('msg_f', BODY, nowSeconds, `whsec_${Buffer.from('attacker').toString('base64')}`),
    body: BODY,
  })
  forged.assertProblem(401, 'FCT_E108')
  const problem = forged.json<Record<string, unknown>>()
  assert.equal(problem.detail, 'The webhook delivery was rejected.')
  assert.ok(!/signature|timestamp|tolerance|replay|secret/i.test(forged.text), `the body leaks a reason: ${forged.text}`)

  // Tampered body, stale timestamp, and no signature at all give the same answer.
  const tampered = await app.http.post('/hooks', { headers: standardHeaders('msg_t'), body: `${BODY} ` })
  const stale = await app.http.post('/hooks', { headers: standardHeaders('msg_s', BODY, nowSeconds - 3600), body: BODY })
  const bare = await app.http.post('/hooks', { headers: { 'content-type': 'application/json' }, body: BODY })
  for (const response of [tampered, stale, bare]) {
    response.assertProblem(401, 'FCT_E108')
    assert.equal(response.json<Record<string, unknown>>().detail, problem.detail)
  }
  assert.deepEqual(handled, [])
})

test('a replayed delivery gets 401 and is processed only once', async () => {
  const handled: WebhookEvent[] = []
  await using app = await receiverApp({ driver: 'standard', secret: SECRET }, handled)
  const send = () => app.http.post('/hooks', { headers: standardHeaders('msg_once'), body: BODY })
  ;(await send()).assertStatus(200)
  ;(await send()).assertProblem(401, 'FCT_E108')
  ;(await send()).assertProblem(401, 'FCT_E108')
  assert.equal(handled.length, 1)
  assert.equal(handled[0]?.id, 'msg_once')
  assert.equal(handled[0]?.rawBody, BODY, 'the handler still sees the unparsed body')
  // A different delivery id is a different event.
  ;(await app.http.post('/hooks', { headers: standardHeaders('msg_twice'), body: BODY })).assertStatus(200)
  assert.equal(handled.length, 2)
})

test('process callback receives each first delivery; a failing callback lets the sender retry', async () => {
  const seen: string[] = []
  let failNext = true
  const store = createMemoryStore()
  await using app = await createTestApp({
    plugins: [http()],
    routes: (router) => {
      router.post('/hooks', {
        use: [webhookReceiver({
          driver: 'standard',
          secret: SECRET,
          cache: store,
          now: () => NOW,
          process: (event) => {
            if (failNext) {
              failNext = false
              throw new Error('queue is down')
            }
            seen.push(event.id)
          },
        })],
      }, () => ({ unreachable: true }))
    },
  })
  const send = () => app.http.post('/hooks', { headers: standardHeaders('msg_retry'), body: BODY })
  assert.equal((await send()).status, 500)
  const ok = await send()
  ok.assertStatus(200)
  ok.assertJson({ received: true })
  ;(await send()).assertProblem(401, 'FCT_E108')
  assert.deepEqual(seen, ['msg_retry'])
})

test('replay protection works across receivers sharing the cache (separate processes)', async () => {
  const shared = createMemoryStore()
  const handled: WebhookEvent[] = []
  const build = () => createTestApp({
    plugins: [http()],
    routes: (router) => {
      router.post('/hooks', { use: [webhookReceiver({ driver: 'github', secret: 'gh', cache: shared })] }, (ctx) => {
        handled.push(webhookEvent(ctx))
        return { ok: true }
      })
    },
  })
  await using first = await build()
  await using second = await build()
  const body = '{"zen":"keep it logically awesome"}'
  const headers = { 'content-type': 'application/json', 'x-github-delivery': 'd-1', 'x-hub-signature-256': `sha256=${createHmac('sha256', 'gh').update(body).digest('hex')}` }
  ;(await first.http.post('/hooks', { headers, body })).assertStatus(200)
  ;(await second.http.post('/hooks', { headers, body })).assertProblem(401, 'FCT_E108')
  assert.equal(handled.length, 1)
})

test('github: the replay id is SHA-256 of the signed body; X-GitHub-Delivery is exposed, never the key', () => {
  const secret = 'gh-secret'
  const signature = `sha256=${createHmac('sha256', secret).update(BODY).digest('hex')}`
  const bodyKey = `github:${createHash('sha256').update(BODY).digest('hex')}`
  const first = verifyDelivery({ driver: 'github', secret, headers: new Headers({ 'x-hub-signature-256': signature, 'x-github-delivery': 'gh-a' }), rawBody: BODY })
  const resent = verifyDelivery({ driver: 'github', secret, headers: new Headers({ 'x-hub-signature-256': signature, 'x-github-delivery': 'gh-b' }), rawBody: BODY })
  assert.equal(first.id, bodyKey)
  assert.equal(resent.id, bodyKey)
  assert.equal(first.deliveryId, 'gh-a')
  assert.equal(resent.deliveryId, 'gh-b')
})

test('github: a signed delivery without X-GitHub-Delivery is still refused', () => {
  const secret = 'gh-secret'
  const signature = `sha256=${createHmac('sha256', secret).update(BODY).digest('hex')}`
  rejection(() => verifyDelivery({ driver: 'github', secret, headers: new Headers({ 'x-hub-signature-256': signature }), rawBody: BODY }))
  rejection(() => verifyDelivery({ driver: 'github', secret, headers: new Headers({ 'x-hub-signature-256': signature, 'x-github-delivery': '' }), rawBody: BODY }))
})

test('github: a captured delivery resent with a new X-GitHub-Delivery is refused as a replay', async () => {
  const handled: WebhookEvent[] = []
  await using app = await receiverApp({ driver: 'github', secret: 'gh' }, handled)
  const body = '{"zen":"keep it logically awesome"}'
  const signature = `sha256=${createHmac('sha256', 'gh').update(body).digest('hex')}`
  const send = (delivery: string) => app.http.post('/hooks', { headers: { 'content-type': 'application/json', 'x-github-delivery': delivery, 'x-hub-signature-256': signature }, body })
  ;(await send('captured-1')).assertStatus(200)
  ;(await send('forged-2')).assertProblem(401, 'FCT_E108')
  assert.equal(handled.length, 1)
})

test('github: two different signed bodies are both accepted', async () => {
  const handled: WebhookEvent[] = []
  await using app = await receiverApp({ driver: 'github', secret: 'gh' }, handled)
  const send = (body: string, delivery: string) =>
    app.http.post('/hooks', { headers: { 'content-type': 'application/json', 'x-github-delivery': delivery, 'x-hub-signature-256': `sha256=${createHmac('sha256', 'gh').update(body).digest('hex')}` }, body })
  ;(await send('{"action":"opened"}', 'd-1')).assertStatus(200)
  ;(await send('{"action":"closed"}', 'd-2')).assertStatus(200)
  assert.equal(handled.length, 2)
  assert.notEqual(handled[0]?.id, handled[1]?.id)
})

// ── outgoing ────────────────────────────────────────────────────────────────────────────────────
test('sendWebhook signs per Standard Webhooks and the receiver verifies it', async () => {
  const client = createHttpClient({ untrusted: true, resolver: publicResolver })
  client.fake({ 'https://hooks.example/in': { status: 200 } }).preventStrayRequests()
  const result = await sendWebhook({ url: 'https://hooks.example/in', secret: SECRET }, { type: 'order.created', data: { id: 7 } }, { client, now: () => NOW })
  assert.equal(result.ok, true)
  assert.match(result.id, /^msg_[0-9a-f]{32}$/)

  const [sent] = client.recorded()
  assert.ok(sent !== undefined)
  assert.equal(sent.method, 'POST')
  assert.equal(sent.headers['webhook-id'], result.id)
  assert.equal(sent.headers['webhook-timestamp'], String(nowSeconds))
  assert.deepEqual(JSON.parse(sent.body ?? ''), { type: 'order.created', timestamp: NOW.toISOString(), data: { id: 7 } })
  const event = verifyDelivery({ driver: 'standard', secret: SECRET, headers: new Headers(sent.headers), rawBody: sent.body ?? '', now: () => NOW })
  assert.equal(event.id, result.id)

  client.fake({ 'https://hooks.example/down': { status: 503 } })
  const failed = await sendWebhook({ url: 'https://hooks.example/down', secret: SECRET }, { id: 'evt_9', type: 'x', data: null }, { client, now: () => NOW })
  assert.deepEqual(failed, { id: 'evt_9', status: 503, ok: false })
})

test('sendWebhook refuses endpoints that point inside the network (SSRF)', async () => {
  const client = createHttpClient({ resolver: async (host) => (host === 'evil.example' ? [{ address: '10.0.0.8', family: 4 as const }] : [{ address: '93.184.216.34', family: 4 as const }]) })
  client.fake({ '*': { status: 200 } })
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8080/hook', 'http://[::1]/hook', 'https://evil.example/hook', 'file:///etc/passwd']) {
    await assert.rejects(sendWebhook({ url, secret: SECRET }, { type: 'x', data: {} }, { client }), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E106', url)
  }
  assert.equal(client.recorded().length, 0, 'nothing was sent')
})

test('sendWebhook does not follow redirects: a redirecting endpoint is a failed delivery', async () => {
  const client = createHttpClient({ resolver: async () => [{ address: '93.184.216.34', family: 4 as const }] })
  client.fake({ 'https://hooks.example/moved': { status: 302, headers: { location: 'http://10.0.0.1/' } } }).preventStrayRequests()
  await assert.rejects(sendWebhook({ url: 'https://hooks.example/moved', secret: SECRET }, { type: 'x', data: {} }, { client }), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E107')
  assert.equal(client.recorded().length, 1, 'the redirect target was never contacted')
})
