import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { Notifiable, Notification, NotificationChannel, WebPushSubscription } from './contracts.ts'

/** RFC 8188 record size used by Web Push (RFC 8291 §4). */
const RECORD_SIZE = 4096
const TAG_LENGTH = 16
/** A record holds the plaintext, the one-octet padding delimiter and the 16-octet tag, so one push carries at most this. */
const MAX_PLAINTEXT = RECORD_SIZE - TAG_LENGTH - 1
const CURVE = 'prime256v1'
/** VAPID tokens last 12 hours: RFC 8292 §2 allows at most 24. */
const JWT_LIFETIME_SECONDS = 12 * 60 * 60

const toBase64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
const fromBase64Url = (text: string): Buffer => Buffer.from(text, 'base64url')
const hkdf = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
/** P-256 scalars are 32 octets; node may return one with a stripped leading zero. */
const padScalar = (bytes: Buffer): Buffer => (bytes.length === 32 ? bytes : Buffer.concat([Buffer.alloc(32 - bytes.length), bytes]))

/** Keys of the application server, as created by {@link generateVapidKeys}. Both are base64url. */
export interface VapidKeys {
  /** Uncompressed P-256 point, 65 octets. Also sent to the browser as `applicationServerKey`. */
  readonly publicKey: string
  /** The 32-octet private scalar. Keep it secret: it signs every push request. */
  readonly privateKey: string
}

/** The `webPush()` channel options. */
export interface WebPushOptions {
  readonly vapid: VapidKeys & {
    /** `mailto:` or `https:` contact of the operator, sent in every VAPID token (RFC 8292 §2.1). */
    readonly subject: string
  }
  /** Seconds the push service keeps an undelivered message. Default 86 400. */
  readonly ttl?: number
  /** How urgent the push is for battery saving (RFC 8030 §5.3). Default `normal`. */
  readonly urgency?: 'very-low' | 'low' | 'normal' | 'high'
  /** Replaces an earlier undelivered message with the same topic: up to 32 URL-safe characters (RFC 8030 §5.4). */
  readonly topic?: string
  /** Called when the push service answers 404 or 410: the subscription is gone and should be deleted. */
  readonly onExpired?: (subscription: WebPushSubscription, user: Notifiable) => void | Promise<void>
  /** Replaces the global `fetch`, for tests or a proxy. */
  readonly fetch?: typeof fetch
}

interface Keys {
  readonly publicKey: string
  readonly privateKey: string
  readonly subject: string
}

/** Creates a new VAPID key pair. Store both keys in configuration: the public key goes to the browser. */
export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH(CURVE)
  ecdh.generateKeys()
  return { publicKey: toBase64Url(ecdh.getPublicKey(undefined, 'uncompressed')), privateKey: toBase64Url(padScalar(ecdh.getPrivateKey())) }
}

/** Checks a key pair and returns the signing key. The error never names the key material. */
function signingKey(vapid: Keys): ReturnType<typeof createPrivateKey> {
  const publicKey = fromBase64Url(vapid.publicKey)
  const privateKey = fromBase64Url(vapid.privateKey)
  if (publicKey.length !== 65 || publicKey[0] !== 0x04 || privateKey.length > 32) throw new RangeError('The VAPID key pair is malformed.')
  if (!/^(mailto|https):/.test(vapid.subject)) throw new RangeError('The VAPID subject must start with mailto: or https:.')
  const derived = createECDH(CURVE)
  derived.setPrivateKey(padScalar(privateKey))
  if (!derived.getPublicKey(undefined, 'uncompressed').equals(publicKey)) throw new RangeError('The VAPID private key does not match the public key.')
  return createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x: toBase64Url(publicKey.subarray(1, 33)), y: toBase64Url(publicKey.subarray(33, 65)), d: toBase64Url(padScalar(privateKey)) },
    format: 'jwk',
  })
}

/**
 * Encrypts one push message with `aes128gcm` (RFC 8291 §3 and RFC 8188): ECDH with the subscription key,
 * HKDF with its auth secret, one record. The body is `salt ‖ rs ‖ idlen ‖ keyid ‖ record`.
 * `asPrivateKey` and `salt` exist so tests can reproduce a message; production leaves them out.
 */
export function encryptWebPush(plaintext: Uint8Array, subscription: { readonly p256dh: Uint8Array; readonly auth: Uint8Array }, options: { readonly asPrivateKey?: Uint8Array; readonly salt?: Uint8Array } = {}): Buffer {
  if (plaintext.byteLength > MAX_PLAINTEXT) throw new RangeError(`A Web Push payload holds at most ${MAX_PLAINTEXT} bytes; this one has ${plaintext.byteLength}.`)
  if (subscription.p256dh.length !== 65 || subscription.p256dh[0] !== 0x04 || subscription.auth.length !== 16) {
    throw new FactoriaError('FCT_E160', 'The push subscription keys are malformed.', { meta: { provider: 'web-push' }, expose: false })
  }
  const as = createECDH(CURVE)
  if (options.asPrivateKey === undefined) as.generateKeys()
  else as.setPrivateKey(padScalar(Buffer.from(options.asPrivateKey)))
  const asPublic = as.getPublicKey(undefined, 'uncompressed')
  let ecdhSecret: Buffer
  try {
    ecdhSecret = as.computeSecret(Buffer.from(subscription.p256dh))
  } catch {
    throw new FactoriaError('FCT_E160', 'The push subscription public key is not a valid P-256 point.', { meta: { provider: 'web-push' }, expose: false })
  }
  const salt = Buffer.from(options.salt ?? randomBytes(16))

  // RFC 8291 §3.3: IKM from the shared secret, salted with the auth secret, bound to both public keys.
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), Buffer.from(subscription.p256dh), asPublic])
  const ikm = hkdf(ecdhSecret, subscription.auth, keyInfo, 32)
  // RFC 8188 §2.2 and §2.3: content-encryption key and nonce from the salt.
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)

  // One record: plaintext, then 0x02 (the last-record delimiter), then the tag.
  const cipher = createCipheriv('aes-128-gcm', cek, nonce, { authTagLength: TAG_LENGTH })
  const record = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()])
  const recordSize = Buffer.alloc(4)
  recordSize.writeUInt32BE(RECORD_SIZE)
  return Buffer.concat([salt, recordSize, Buffer.from([asPublic.length]), asPublic, record])
}

/**
 * The `Authorization` header for one push request (RFC 8292 §3): an ES256 JWT whose `aud` is the origin of
 * the endpoint, plus the public key. The token is the only place the private key is used.
 */
export function vapidAuthorization(endpoint: string, keys: Keys, now: number = Date.now()): string {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:') throw new FactoriaError('FCT_E160', 'A Web Push endpoint must be https.', { meta: { provider: 'web-push' }, expose: false })
  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = toBase64Url(Buffer.from(JSON.stringify({ aud: url.origin, exp: Math.floor(now / 1000) + JWT_LIFETIME_SECONDS, sub: keys.subject })))
  const input = `${header}.${claims}`
  // ES256 signatures are the raw r ‖ s pair (JWS), not DER: `ieee-p1363`.
  const signature = sign('sha256', Buffer.from(input), { key: signingKey(keys), dsaEncoding: 'ieee-p1363' })
  return `vapid t=${input}.${toBase64Url(signature)}, k=${keys.publicKey}`
}

/** A refusal names the provider and its HTTP status only; the endpoint and the headers stay out. */
function refused(status: number): FactoriaError {
  return new FactoriaError('FCT_E160', `The push service refused the message (HTTP ${status}).`, { meta: { provider: 'web-push', providerStatus: status }, expose: false })
}

/**
 * The `webPush` channel. Reads `user.pushSubscriptions` and the payload from `toChannel.webPush`, encrypts it
 * for each subscription and posts it to the subscription's endpoint. A 404 or 410 answer calls `onExpired`.
 */
export function webPush(options: WebPushOptions): NotificationChannel {
  const keys: Keys = { publicKey: options.vapid.publicKey, privateKey: options.vapid.privateKey, subject: options.vapid.subject }
  signingKey(keys) // Validates the key pair now, so configuration errors surface at boot.
  const ttl = options.ttl ?? 86_400
  if (!Number.isInteger(ttl) || ttl < 0) throw new RangeError('The Web Push ttl must be a whole number of seconds, 0 or more.')
  if (options.topic !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(options.topic)) throw new RangeError('A Web Push topic is 1–32 URL-safe characters.')
  const send = options.fetch ?? fetch

  async function deliver(subscription: WebPushSubscription, body: Buffer, user: Notifiable): Promise<void> {
    const response = await send(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidAuthorization(subscription.endpoint, keys),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(ttl),
        ...(options.urgency === undefined ? {} : { urgency: options.urgency }),
        ...(options.topic === undefined ? {} : { topic: options.topic }),
      },
      body: new Uint8Array(body),
    })
    await response.body?.cancel()
    if (response.status === 404 || response.status === 410) {
      await options.onExpired?.(subscription, user)
      return
    }
    if (!response.ok) throw refused(response.status)
  }

  return {
    async send(user, notification: Notification) {
      const subscriptions = user.pushSubscriptions ?? []
      if (subscriptions.length === 0) {
        throw new FactoriaError('FCT_E103', `Notification "${notification.type}" uses the webPush channel, but user ${user.id} has no push subscriptions.`, { meta: { notification: notification.type }, expose: false })
      }
      const payload = notification.payloadFor('webPush', user)
      if (payload === undefined) throw new TypeError(`Notification "${notification.type}" uses the webPush channel but has no toChannel.webPush().`)
      const plaintext = Buffer.from(JSON.stringify(payload))
      // Every subscription gets its own attempt; the first failure is reported after the rest were tried.
      let failure: unknown
      for (const subscription of subscriptions) {
        try {
          const body = encryptWebPush(plaintext, { p256dh: fromBase64Url(subscription.keys.p256dh), auth: fromBase64Url(subscription.keys.auth) })
          await deliver(subscription, body, user)
        } catch (error) {
          failure ??= error
        }
      }
      if (failure !== undefined) throw failure
    },
  }
}
