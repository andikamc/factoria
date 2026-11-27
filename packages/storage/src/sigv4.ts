import { createHash, createHmac } from 'node:crypto'

/**
 * AWS Signature Version 4 with `node:crypto` only. These two functions are exported so the
 * AWS documentation vectors can be checked byte for byte (see the tests).
 */

export interface SigV4Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  readonly region: string
  /** `s3` for object storage. */
  readonly service: string
}

export const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'

export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Uint8Array, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest()

/** RFC 3986 percent-encoding as SigV4 demands: only `A-Z a-z 0-9 - _ . ~` stay, `/` stays when `keepSlash`. */
export function encodeRfc3986(value: string, keepSlash = false): string {
  let out = ''
  for (const byte of Buffer.from(value, 'utf8')) {
    const char = String.fromCharCode(byte)
    if (/[A-Za-z0-9\-_.~]/.test(char) || (keepSlash && char === '/')) out += char
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

/** `YYYYMMDDTHHMMSSZ` */
export function amzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function canonicalQuery(params: Iterable<[string, string]>): string {
  return [...params]
    .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const)
    .toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
}

/** Canonical URI for S3: each segment encoded once (S3 does not double-encode); the path is taken as sent. */
function canonicalUri(url: URL): string {
  const path = url.pathname === '' ? '/' : url.pathname
  return path
    .split('/')
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join('/')
}

function signingKey(secret: string, day: string, credentials: SigV4Credentials): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), credentials.region), credentials.service), 'aws4_request')
}

export interface SignedRequest {
  /** Value for the `Authorization` header. */
  readonly authorization: string
  /** Headers to send in addition to the caller's: `x-amz-date`, `x-amz-content-sha256`, `x-amz-security-token`. */
  readonly headers: Record<string, string>
  readonly signedHeaders: string
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly signature: string
}

export interface SignInput {
  readonly method: string
  readonly url: URL
  /** Headers that will be sent and must be signed (besides the ones this function adds). `host` is derived from the URL. */
  readonly headers?: Readonly<Record<string, string>>
  /** Hex SHA-256 of the body, or `UNSIGNED-PAYLOAD`. */
  readonly payloadHash: string
  readonly date: Date
  readonly credentials: SigV4Credentials
}

/** Signs a request with the `Authorization` header (SigV4, S3 flavour). */
export function signRequest(input: SignInput): SignedRequest {
  const { credentials } = input
  const stamp = amzDate(input.date)
  const day = stamp.slice(0, 8)
  const added: Record<string, string> = { 'x-amz-content-sha256': input.payloadHash, 'x-amz-date': stamp }
  if (credentials.sessionToken !== undefined) added['x-amz-security-token'] = credentials.sessionToken

  const all = new Map<string, string>()
  for (const [name, value] of Object.entries({ ...input.headers, ...added })) all.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  all.set('host', input.url.host)
  const names = [...all.keys()].toSorted()
  const canonicalHeaders = names.map((name) => `${name}:${all.get(name)}\n`).join('')
  const signedHeaders = names.join(';')

  const canonicalRequest = [input.method.toUpperCase(), canonicalUri(input.url), canonicalQuery(input.url.searchParams), canonicalHeaders, signedHeaders, input.payloadHash].join('\n')
  const scope = `${day}/${credentials.region}/${credentials.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = createHmac('sha256', signingKey(credentials.secretAccessKey, day, credentials)).update(stringToSign, 'utf8').digest('hex')
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    headers: added,
    signedHeaders,
    canonicalRequest,
    stringToSign,
    signature,
  }
}

export interface PresignInput {
  readonly method: string
  readonly url: URL
  readonly expiresInSeconds: number
  readonly date: Date
  readonly credentials: SigV4Credentials
  /** Headers the uploader must send with the exact values given; they are signed too. `host` is always signed. */
  readonly headers?: Readonly<Record<string, string>>
}

export interface PresignedUrl {
  readonly url: string
  readonly signature: string
  readonly canonicalRequest: string
}

/** Presigns a URL (query-string authentication, only `host` signed, payload unsigned). */
export function presignUrl(input: PresignInput): PresignedUrl {
  const { credentials } = input
  const stamp = amzDate(input.date)
  const day = stamp.slice(0, 8)
  const scope = `${day}/${credentials.region}/${credentials.service}/aws4_request`
  const target = new URL(input.url)
  const signed = new Map<string, string>([['host', target.host]])
  for (const [name, value] of Object.entries(input.headers ?? {})) signed.set(name.toLowerCase(), value.trim().replace(/\s+/g, ' '))
  const names = [...signed.keys()].toSorted()
  const signedHeaders = names.join(';')
  const canonicalHeaders = names.map((name) => `${name}:${signed.get(name)}\n`).join('')
  target.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  target.searchParams.set('X-Amz-Credential', `${credentials.accessKeyId}/${scope}`)
  target.searchParams.set('X-Amz-Date', stamp)
  target.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.min(604_800, Math.floor(input.expiresInSeconds)))))
  target.searchParams.set('X-Amz-SignedHeaders', signedHeaders)
  if (credentials.sessionToken !== undefined) target.searchParams.set('X-Amz-Security-Token', credentials.sessionToken)

  const canonicalRequest = [input.method.toUpperCase(), canonicalUri(target), canonicalQuery(target.searchParams), canonicalHeaders, signedHeaders, UNSIGNED_PAYLOAD].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = createHmac('sha256', signingKey(credentials.secretAccessKey, day, credentials)).update(stringToSign, 'utf8').digest('hex')
  target.searchParams.set('X-Amz-Signature', signature)
  // Re-serialise the query in the canonical encoding so what we sign is exactly what is sent.
  const query = [...target.searchParams].map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`).join('&')
  return { url: `${target.origin}${target.pathname}?${query}`, signature, canonicalRequest }
}
