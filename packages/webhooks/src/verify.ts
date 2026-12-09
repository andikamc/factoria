import { createHash, createHmac } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import { isRecord } from '@factoria-js/support'
import { safeEqual } from '@factoria-js/support/crypto'
import type { VerifyInput, WebhookEvent } from './contracts.ts'

const DEFAULT_TOLERANCE_SECONDS = 300

/**
 * Every failure is the same FCT_E108 with the same public message. The reason goes in `meta`
 * (for logs) and never into the response body, so a forger learns nothing from the answer.
 */
function invalid(reason: string): never {
  throw new FactoriaError('FCT_E108', 'The webhook delivery was rejected.', { meta: { reason } })
}

// An empty secret is an unset environment variable, and an HMAC keyed with '' is computable by anyone: it never verifies.
const secretsOf = (secret: string | readonly string[]): readonly string[] => (typeof secret === 'string' ? [secret] : secret).filter((entry) => entry !== '')

function checkTimestamp(raw: string | null | undefined, input: VerifyInput): number {
  if (raw === null || raw === undefined || !/^\d{1,12}$/.test(raw)) invalid('missing or malformed timestamp')
  const timestamp = Number(raw)
  const nowSeconds = Math.floor((input.now?.() ?? new Date()).getTime() / 1000)
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS
  if (Math.abs(nowSeconds - timestamp) > tolerance) invalid('timestamp outside the tolerance')
  return timestamp
}

const textOf = (body: Uint8Array | string): string => (typeof body === 'string' ? body : new TextDecoder().decode(body))
const bytesOf = (body: Uint8Array | string): Buffer => (typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body.buffer, body.byteOffset, body.byteLength))

function parseJson(rawBody: Uint8Array | string): unknown {
  try {
    return JSON.parse(textOf(rawBody)) as unknown
  } catch {
    return undefined
  }
}

/** The signing key bytes of a Standard Webhooks secret: `whsec_` + base64, or the raw text. */
export function standardSecretBytes(secret: string): Buffer {
  return secret.startsWith('whsec_') ? Buffer.from(secret.slice('whsec_'.length), 'base64') : Buffer.from(secret, 'utf8')
}

/** `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">` for one secret. */
export function standardSignature(secret: string, id: string, timestamp: number | string, body: Uint8Array | string): string {
  const mac = createHmac('sha256', standardSecretBytes(secret))
  mac.update(`${id}.${timestamp}.`, 'utf8')
  mac.update(bytesOf(body))
  return `v1,${mac.digest('base64')}`
}

function verifyStandard(input: VerifyInput): string {
  const id = input.headers.get('webhook-id')
  const timestamp = checkTimestamp(input.headers.get('webhook-timestamp'), input)
  const header = input.headers.get('webhook-signature')
  if (id === null || id === '' || header === null) invalid('missing headers')
  const candidates = header.split(' ').filter((entry) => entry.startsWith('v1,'))
  let matched = false
  for (const secret of secretsOf(input.secret)) {
    const expected = standardSignature(secret, id, timestamp, input.rawBody)
    // Check every candidate without stopping early so timing does not reveal which one matched.
    for (const candidate of candidates) if (safeEqual(candidate, expected)) matched = true
  }
  if (!matched) invalid('signature mismatch')
  return id
}

function verifyGithub(input: VerifyInput): { readonly id: string; readonly deliveryId?: string } {
  const header = input.headers.get('x-hub-signature-256')
  if (header === null || !/^sha256=[0-9a-f]{64}$/i.test(header)) invalid('missing or malformed signature')
  const given = Buffer.from(header.slice('sha256='.length), 'hex')
  let matched = false
  for (const secret of secretsOf(input.secret)) {
    const expected = createHmac('sha256', secret).update(bytesOf(input.rawBody)).digest()
    if (safeEqual(given, expected)) matched = true
  }
  if (!matched) invalid('signature mismatch')
  const delivery = input.headers.get('x-github-delivery')
  if (delivery === null || delivery === '') invalid('missing delivery id')
  // X-GitHub-Delivery is not signed, so the replay key is built from the signed body instead of the header.
  return { id: `github:${createHash('sha256').update(bytesOf(input.rawBody)).digest('hex')}`, deliveryId: delivery }
}

function verifyStripe(input: VerifyInput): string {
  const header = input.headers.get('stripe-signature')
  if (header === null) invalid('missing signature')
  let timestamp: string | undefined
  const signatures: string[] = []
  for (const part of header.split(',')) {
    const index = part.indexOf('=')
    if (index < 1) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name === 't') timestamp = value
    else if (name === 'v1') signatures.push(value)
  }
  checkTimestamp(timestamp, input)
  let matched = false
  for (const secret of secretsOf(input.secret)) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(bytesOf(input.rawBody)).digest('hex')
    for (const candidate of signatures) if (safeEqual(candidate.toLowerCase(), expected)) matched = true
  }
  if (!matched) invalid('signature mismatch')
  const body = parseJson(input.rawBody)
  const id = isRecord(body) && typeof body.id === 'string' && body.id !== '' ? body.id : undefined
  // Without an event id fall back to the signature itself: a byte-identical replay still collides.
  return id ?? `sig:${createHash('sha256').update(header).digest('hex')}`
}

function verifyMidtrans(input: VerifyInput): string {
  const body = parseJson(input.rawBody)
  if (!isRecord(body)) invalid('the body is not a JSON object')
  const { order_id: orderId, status_code: statusCode, gross_amount: grossAmount, signature_key: signatureKey } = body
  if (typeof orderId !== 'string' || typeof statusCode !== 'string' || typeof grossAmount !== 'string' || typeof signatureKey !== 'string') invalid('missing fields')
  let matched = false
  for (const serverKey of secretsOf(input.secret)) {
    const expected = createHash('sha512').update(`${orderId}${statusCode}${grossAmount}${serverKey}`, 'utf8').digest('hex')
    if (safeEqual(signatureKey.toLowerCase(), expected)) matched = true
  }
  if (!matched) invalid('signature mismatch')
  const transactionId = typeof body.transaction_id === 'string' ? body.transaction_id : ''
  const status = typeof body.transaction_status === 'string' ? body.transaction_status : ''
  return `${orderId}:${transactionId}:${status}`
}

/**
 * Checks a delivery's signature (and, where the scheme signs one, its timestamp) against the raw body.
 * Returns the delivery id. Throws FCT_E108 for any problem, always with the same public message.
 */
export function verifyDelivery(input: VerifyInput): WebhookEvent {
  let verified: { readonly id: string; readonly deliveryId?: string }
  switch (input.driver) {
    case 'standard':
      verified = { id: verifyStandard(input) }
      break
    case 'github':
      verified = verifyGithub(input)
      break
    case 'stripe':
      verified = { id: verifyStripe(input) }
      break
    case 'midtrans':
      verified = { id: verifyMidtrans(input) }
      break
    default:
      invalid('unknown driver')
  }
  return {
    id: verified.id,
    ...(verified.deliveryId === undefined ? {} : { deliveryId: verified.deliveryId }),
    driver: input.driver,
    payload: parseJson(input.rawBody),
    rawBody: textOf(input.rawBody),
    headers: input.headers,
  }
}
