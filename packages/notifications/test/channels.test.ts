import assert from 'node:assert/strict'
import { createDecipheriv, createECDH, createPublicKey, createVerify, hkdfSync, randomBytes } from 'node:crypto'
import { it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { defineNotification, encryptWebPush, generateVapidKeys, isE164, sms, twilio, twilioWhatsApp, vapidAuthorization, webPush, whatsapp, whatsAppCloud } from '../src/index.ts'
import type { Notifiable } from '../src/index.ts'

const hkdf = (ikm: Buffer, salt: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync('sha256', ikm, salt, info, length))

/** A browser's push subscription: its key pair and auth secret, as PushManager would report them. */
function browser() {
  const ua = createECDH('prime256v1')
  ua.generateKeys()
  return { ua, p256dh: ua.getPublicKey(undefined, 'uncompressed'), auth: randomBytes(16) }
}

/** The receiver side of RFC 8291 §3 and RFC 8188 §2: what a browser does with the body. */
function receive(body: Buffer, ua: ReturnType<typeof createECDH>, auth: Buffer): Buffer {
  const salt = body.subarray(0, 16)
  const recordSize = body.readUInt32BE(16)
  const keyIdLength = body[20]!
  const asPublic = body.subarray(21, 21 + keyIdLength)
  const record = body.subarray(21 + keyIdLength)
  assert.equal(recordSize, 4096)
  assert.equal(keyIdLength, 65)
  assert.equal(asPublic[0], 0x04)

  const secret = ua.computeSecret(asPublic)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(undefined, 'uncompressed'), asPublic])
  const ikm = hkdf(secret, auth, keyInfo, 32)
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)
  const tag = record.subarray(record.length - 16)
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce, { authTagLength: 16 })
  decipher.setAuthTag(tag)
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()])
  // The last record ends with the 0x02 delimiter followed by zero padding.
  let end = padded.length - 1
  while (end >= 0 && padded[end] === 0) end--
  assert.equal(padded[end], 0x02, 'the last record carries the 0x02 delimiter')
  return padded.subarray(0, end)
}

it('aes128gcm round trip: a browser decrypts what the server encrypted (RFC 8291 §3)', () => {
  const user = browser()
  const message = Buffer.from(JSON.stringify({ title: 'Invoice paid', body: 'Thanks Ada' }))
  const body = encryptWebPush(message, { p256dh: user.p256dh, auth: user.auth })
  assert.deepEqual(receive(body, user.ua, user.auth), message)
})

it('round trip with the RFC 8291 header fields and a fixed server key and salt', () => {
  const user = browser()
  const as = createECDH('prime256v1')
  as.generateKeys()
  const salt = randomBytes(16)
  const body = encryptWebPush(Buffer.from('hello'), { p256dh: user.p256dh, auth: user.auth }, { asPrivateKey: as.getPrivateKey(), salt })
  assert.deepEqual(body.subarray(0, 16), salt, 'salt comes first')
  assert.deepEqual(body.subarray(21, 86), as.getPublicKey(undefined, 'uncompressed'), 'keyid is the server public key')
  assert.deepEqual(receive(body, user.ua, user.auth), Buffer.from('hello'))
})

const b64 = (text: string): Buffer => Buffer.from(text, 'base64url')

it('reproduces the RFC 8291 Section 5 example byte for byte', () => {
  const body = encryptWebPush(Buffer.from('When I grow up, I want to be a watermelon'), {
    p256dh: b64('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
    auth: b64('BTBZMqHH6r4Tts7J_aSIgg'),
  }, { asPrivateKey: b64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: b64('DGv6ra1nlYgDCS1FRnbzlw') })
  // Header (Appendix A) and ciphertext, as printed in the RFC.
  assert.equal(body.subarray(0, 86).toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8')
  assert.equal(body.subarray(86).toString('base64url'), '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ')
})

it('a tampered record fails authentication', () => {
  const user = browser()
  const body = encryptWebPush(Buffer.from('secret'), { p256dh: user.p256dh, auth: user.auth })
  body[body.length - 1]! ^= 0x01
  assert.throws(() => receive(body, user.ua, user.auth))
})

it('a payload longer than one record is refused', () => {
  const user = browser()
  assert.throws(() => encryptWebPush(Buffer.alloc(4096), { p256dh: user.p256dh, auth: user.auth }), RangeError)
})

it('VAPID: the ES256 token verifies against the public key and carries aud, exp ≤ 24 h and sub', () => {
  const keys = generateVapidKeys()
  const now = Date.UTC(2026, 10, 30)
  const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', { ...keys, subject: 'mailto:ops@factoria.id' }, now)
  const match = /^vapid t=([^,]+), k=(.+)$/.exec(header)
  assert.ok(match)
  const [input, signature] = [match[1]!.slice(0, match[1]!.lastIndexOf('.')), match[1]!.slice(match[1]!.lastIndexOf('.') + 1)]
  assert.equal(match[2], keys.publicKey)

  const [h, c] = input.split('.') as [string, string]
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { typ: 'JWT', alg: 'ES256' })
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString()) as { aud: string; exp: number; sub: string }
  assert.equal(claims.aud, 'https://fcm.googleapis.com')
  assert.equal(claims.sub, 'mailto:ops@factoria.id')
  assert.ok(claims.exp - now / 1000 <= 24 * 60 * 60, 'exp is at most 24 hours ahead')
  assert.ok(claims.exp > now / 1000)

  const publicBytes = Buffer.from(keys.publicKey, 'base64url')
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: publicBytes.subarray(1, 33).toString('base64url'), y: publicBytes.subarray(33, 65).toString('base64url') }, format: 'jwk' })
  const verifier = createVerify('sha256')
  verifier.update(input)
  assert.equal(verifier.verify({ key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true)
})

it('webPush posts the encrypted body with the headers and the VAPID authorization', async () => {
  const keys = generateVapidKeys()
  const user = browser()
  const calls: { url: string; init: RequestInit }[] = []
  const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response(null, { status: 201 })
  }) as typeof fetch
  const channel = webPush({ vapid: { ...keys, subject: 'mailto:ops@factoria.id' }, ttl: 60, urgency: 'high', topic: 'invoice', fetch: fetchMock })
  const endpoint = 'https://push.example.test/send/1'
  const user1: Notifiable = { id: 1, pushSubscriptions: [{ endpoint, keys: { p256dh: user.p256dh.toString('base64url'), auth: user.auth.toString('base64url') } }] }
  const note = defineNotification<Notifiable>({ type: 'push', via: () => ['webPush'], toChannel: { webPush: () => ({ title: 'Paid' }) } })
  await channel.send(user1, note)

  assert.equal(calls.length, 1)
  const { url, init } = calls[0]!
  assert.equal(url, endpoint)
  const headers = init.headers as Record<string, string>
  assert.equal(init.method, 'POST')
  assert.equal(headers['content-encoding'], 'aes128gcm')
  assert.equal(headers.ttl, '60')
  assert.equal(headers.urgency, 'high')
  assert.equal(headers.topic, 'invoice')
  assert.match(headers.authorization!, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/)
  const received = receive(Buffer.from(init.body as Uint8Array), user.ua, user.auth)
  assert.deepEqual(JSON.parse(received.toString()), { title: 'Paid' })
})

it('webPush: a 410 answer calls onExpired and does not fail', async () => {
  const keys = generateVapidKeys()
  const user = browser()
  const expired: string[] = []
  const channel = webPush({
    vapid: { ...keys, subject: 'mailto:ops@factoria.id' },
    fetch: (async () => new Response('gone', { status: 410 })) as typeof fetch,
    onExpired: (subscription) => {
      expired.push(subscription.endpoint)
    },
  })
  const endpoint = 'https://push.example.test/send/gone'
  const note = defineNotification<Notifiable>({ type: 'push', via: () => ['webPush'], toChannel: { webPush: () => ({ t: 1 }) } })
  await channel.send({ id: 2, pushSubscriptions: [{ endpoint, keys: { p256dh: user.p256dh.toString('base64url'), auth: user.auth.toString('base64url') } }] }, note)
  assert.deepEqual(expired, [endpoint])
})

it('webPush: a 500 answer is FCT_E160 and carries no token or endpoint', async () => {
  const keys = generateVapidKeys()
  const user = browser()
  const channel = webPush({ vapid: { ...keys, subject: 'mailto:ops@factoria.id' }, fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch })
  const note = defineNotification<Notifiable>({ type: 'push', via: () => ['webPush'], toChannel: { webPush: () => ({ t: 1 }) } })
  const error = await channel
    .send({ id: 3, pushSubscriptions: [{ endpoint: 'https://push.example.test/x', keys: { p256dh: user.p256dh.toString('base64url'), auth: user.auth.toString('base64url') } }] }, note)
    .then(() => undefined, (failure: unknown) => failure)
  assert.ok(isFactoriaError(error) && error.code === 'FCT_E160')
  assert.equal(error.status, 502)
  assert.ok(!error.message.includes(keys.privateKey) && !error.message.includes(keys.publicKey))
  assert.ok(!JSON.stringify(error.meta).includes('push.example.test'))
})

it('an endpoint that is not https is refused before anything is sent', () => {
  const keys = generateVapidKeys()
  assert.throws(() => vapidAuthorization('http://push.example.test/x', { ...keys, subject: 'mailto:ops@factoria.id' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E160')
})

it('a mismatched VAPID key pair is rejected at configuration time', () => {
  const keys = generateVapidKeys()
  const other = generateVapidKeys()
  assert.throws(() => webPush({ vapid: { publicKey: keys.publicKey, privateKey: other.privateKey, subject: 'mailto:ops@factoria.id' } }), RangeError)
})

it('E.164 validation accepts + and up to 15 digits only', () => {
  assert.equal(isE164('+6281234567890'), true)
  assert.equal(isE164('6281234567890'), false)
  assert.equal(isE164('+0123'), false)
  assert.equal(isE164('+1234567890123456'), false)
  assert.equal(isE164('+62 812'), false)
})

const TOKEN = 'AC-secret-token-value'
const twilioFetch = (status: number, body: unknown, seen: { url?: string; init?: RequestInit }) =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    seen.url = String(url)
    seen.init = init
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

it('Twilio SMS: basic auth, form body, E.164 recipient and the message id', async () => {
  const seen: { url?: string; init?: RequestInit } = {}
  const provider = twilio({ accountSid: 'ACabc', authToken: TOKEN, from: '+15550001111', fetch: twilioFetch(201, { sid: 'SM123' }, seen) })
  assert.deepEqual(await provider.send('+6281234567890', 'Paid'), { id: 'SM123' })
  assert.equal(seen.url, 'https://api.twilio.com/2010-04-01/Accounts/ACabc/Messages.json')
  const headers = seen.init?.headers as Record<string, string>
  assert.equal(headers.authorization, `Basic ${Buffer.from(`ACabc:${TOKEN}`).toString('base64')}`)
  assert.equal(headers['content-type'], 'application/x-www-form-urlencoded')
  const form = new URLSearchParams(String(seen.init?.body))
  assert.equal(form.get('To'), '+6281234567890')
  assert.equal(form.get('From'), '+15550001111')
  assert.equal(form.get('Body'), 'Paid')
})

it('Twilio WhatsApp: the same API with whatsapp: prefixes', async () => {
  const seen: { url?: string; init?: RequestInit } = {}
  const provider = twilioWhatsApp({ accountSid: 'ACabc', authToken: TOKEN, from: '+15550001111', fetch: twilioFetch(201, { sid: 'SM9' }, seen) })
  await provider.send('+6281234567890', 'Paid')
  const form = new URLSearchParams(String(seen.init?.body))
  assert.equal(form.get('To'), 'whatsapp:+6281234567890')
  assert.equal(form.get('From'), 'whatsapp:+15550001111')
})

it('Twilio errors map to FCT_E160 with the provider code, and never contain the token', async () => {
  const provider = twilio({ accountSid: 'ACabc', authToken: TOKEN, from: '+15550001111', fetch: twilioFetch(401, { code: 20003, message: 'Authenticate' }, {}) })
  const error = await provider.send('+6281234567890', 'x').then(() => undefined, (failure: unknown) => failure)
  assert.ok(isFactoriaError(error) && error.code === 'FCT_E160')
  assert.equal(error.meta.providerStatus, 401)
  assert.equal(error.meta.providerCode, 20003)
  assert.ok(!error.message.includes(TOKEN) && !JSON.stringify(error.meta).includes(TOKEN))
})

it('a network failure on Twilio is FCT_E160 and does not echo the request', async () => {
  const provider = twilio({
    accountSid: 'ACabc',
    authToken: TOKEN,
    from: '+15550001111',
    fetch: (async () => {
      throw new TypeError(`fetch failed for ${TOKEN}`)
    }) as typeof fetch,
  })
  const error = await provider.send('+6281234567890', 'x').then(() => undefined, (failure: unknown) => failure)
  assert.ok(isFactoriaError(error) && error.code === 'FCT_E160')
  assert.ok(!error.message.includes(TOKEN) && !String(error.cause ?? '').includes(TOKEN))
})

it('an invalid recipient number is refused before any request', async () => {
  let called = false
  const provider = twilio({
    accountSid: 'ACabc',
    authToken: TOKEN,
    from: '+15550001111',
    fetch: (async () => {
      called = true
      return new Response('{}')
    }) as typeof fetch,
  })
  await assert.rejects(provider.send('0812', 'x'), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E160')
  assert.equal(called, false)
})

it('WhatsApp Cloud: text and template payloads, bearer token, and the message id', async () => {
  const seen: { url?: string; init?: RequestInit }[] = []
  const fetchMock = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init })
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 })
  }) as typeof fetch
  const provider = whatsAppCloud({ phoneNumberId: '1055', accessToken: TOKEN, fetch: fetchMock })
  assert.deepEqual(await provider.send('+6281234567890', 'Hi'), { id: 'wamid.1' })
  const [textCall] = seen as [(typeof seen)[number]]
  assert.equal(textCall.url, 'https://graph.facebook.com/v21.0/1055/messages')
  assert.equal((textCall.init!.headers as Record<string, string>).authorization, `Bearer ${TOKEN}`)
  assert.deepEqual(JSON.parse(String(textCall.init!.body)), { messaging_product: 'whatsapp', to: '6281234567890', type: 'text', text: { body: 'Hi' } })

  await provider.send('+6281234567890', { name: 'invoice_paid', language: 'en_US', components: [{ type: 'body' }] })
  assert.deepEqual(JSON.parse(String(seen[1]?.init?.body)), {
    messaging_product: 'whatsapp',
    to: '6281234567890',
    type: 'template',
    template: { name: 'invoice_paid', language: { code: 'en_US' }, components: [{ type: 'body' }] },
  })
})

it('WhatsApp Cloud errors carry Meta code and status, never the token', async () => {
  const fetchMock = (async () => new Response(JSON.stringify({ error: { code: 131030, message: 'Recipient not allowed' } }), { status: 400 })) as typeof fetch
  const provider = whatsAppCloud({ phoneNumberId: '1055', accessToken: TOKEN, fetch: fetchMock })
  const error = await provider.send('+6281234567890', 'x').then(() => undefined, (failure: unknown) => failure)
  assert.ok(isFactoriaError(error) && error.code === 'FCT_E160')
  assert.equal(error.meta.providerCode, 131030)
  assert.ok(!error.message.includes(TOKEN) && !JSON.stringify(error.meta).includes(TOKEN))
})

it('sms() and whatsapp() channels send to user.phone and refuse a user without one', async () => {
  const sent: string[] = []
  const provider = { send: async (to: string, message: unknown) => (sent.push(`${to}:${String(message)}`), { id: 'x' }) }
  const smsChannel = sms({ provider })
  const whatsappChannel = whatsapp({ provider })
  const note = defineNotification<Notifiable>({
    type: 'alert',
    via: () => ['sms'],
    toChannel: { sms: () => 'Paid', whatsapp: () => 'Paid on WhatsApp' },
  })
  await smsChannel.send({ id: 1, phone: '+6281234567890' }, note)
  await whatsappChannel.send({ id: 1, phone: '+6281234567890' }, note)
  assert.deepEqual(sent, ['+6281234567890:Paid', '+6281234567890:Paid on WhatsApp'])
  await assert.rejects(smsChannel.send({ id: 2 }, note), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E103')
})
