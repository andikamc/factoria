import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** Output encodings. `'buffer'` returns a `Buffer`; the others return a string. */
export type Digest = 'hex' | 'base64' | 'base64url' | 'buffer'

/** Hash algorithms. `sha1` and `md5` are for interop checksums only, never for security. */
export type HashAlgorithm = 'sha256' | 'sha384' | 'sha512' | 'sha1' | 'md5'

/** HMAC algorithms. `sha1` is for interop (for example TOTP) only, never for new security designs. */
export type HmacAlgorithm = 'sha256' | 'sha384' | 'sha512' | 'sha1'

type TextDigest = Exclude<Digest, 'buffer'>

const bytesOf = (data: string | Uint8Array): Uint8Array => (typeof data === 'string' ? Buffer.from(data, 'utf8') : data)

const encode = (digest: Buffer, encoding: Digest): string | Buffer => (encoding === 'buffer' ? digest : digest.toString(encoding))

/**
 * Hashes `data` (strings are UTF-8) and returns the digest in `encoding`. `'hex'` is the default. `sha1` and `md5` are
 * for interop checksums only, never for security.
 */
export function hash(algorithm: HashAlgorithm, data: string | Uint8Array, encoding: 'buffer'): Buffer
export function hash(algorithm: HashAlgorithm, data: string | Uint8Array, encoding?: TextDigest): string
export function hash(algorithm: HashAlgorithm, data: string | Uint8Array, encoding: Digest = 'hex'): string | Buffer {
  return encode(createHash(algorithm).update(bytesOf(data)).digest(), encoding)
}

/** `hash('sha256', data, encoding)`. */
export function sha256(data: string | Uint8Array, encoding: 'buffer'): Buffer
export function sha256(data: string | Uint8Array, encoding?: TextDigest): string
export function sha256(data: string | Uint8Array, encoding: Digest = 'hex'): string | Buffer {
  return hash('sha256', data, encoding as TextDigest)
}

/**
 * Computes an HMAC of `data` with `key` (strings are UTF-8) and returns it in `encoding`. `'hex'` is the default.
 * `sha1` is for interop (for example TOTP) only, never for new security designs.
 */
export function hmac(algorithm: HmacAlgorithm, key: string | Uint8Array, data: string | Uint8Array, encoding: 'buffer'): Buffer
export function hmac(algorithm: HmacAlgorithm, key: string | Uint8Array, data: string | Uint8Array, encoding?: TextDigest): string
export function hmac(algorithm: HmacAlgorithm, key: string | Uint8Array, data: string | Uint8Array, encoding: Digest = 'hex'): string | Buffer {
  return encode(createHmac(algorithm, bytesOf(key)).update(bytesOf(data)).digest(), encoding)
}

/**
 * A cryptographically random token of `bytes` random bytes (1 to 1024), encoded as `base64url` (default) or `hex`.
 * Throws `RangeError` for any other byte count.
 */
export function randomToken(bytes = 32, encoding: 'base64url' | 'hex' = 'base64url'): string {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024) {
    throw new RangeError(`randomToken bytes must be an integer from 1 to 1024, received ${String(bytes)}.`)
  }
  return randomBytes(bytes).toString(encoding)
}

let uuidLastMs = 0
let uuidCounter = 0

/**
 * A monotonic UUIDv7 (RFC 9562 §6.2, method 1: a 12-bit counter in `rand_a`). Ids made in one process sort in creation
 * order as strings, even within one millisecond and when the clock moves backwards (the last timestamp is kept).
 * `randomUUIDv7()` gives no such guarantee: on Node 26.14, about half of same-millisecond pairs come out of order.
 * Each millisecond's counter starts at a random point in the lower half; past 4096 ids in one millisecond the timestamp
 * is advanced by one, so the order still holds.
 */
export function uuidv7(): string {
  let ms = Date.now()
  if (ms > uuidLastMs) {
    uuidLastMs = ms
    uuidCounter = randomBytes(2).readUInt16BE(0) & 0x7ff
  } else {
    ms = uuidLastMs
    uuidCounter++
    if (uuidCounter > 0xfff) {
      uuidLastMs = ms = uuidLastMs + 1
      uuidCounter = 0
    }
  }
  const bytes = randomBytes(16)
  bytes.writeUIntBE(ms, 0, 6)
  bytes[6] = 0x70 | (uuidCounter >> 8)
  bytes[7] = uuidCounter & 0xff
  bytes[8] = 0x80 | (bytes[8]! & 0x3f)
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** URL-safe alphabet: 64 characters, so every byte maps with no bias. */
const URL_SAFE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/**
 * A random string of `length` characters drawn from `alphabet` (default: 64 URL-safe characters). Each character is
 * uniform over the alphabet: bytes outside the largest multiple of the alphabet size are rejected and redrawn, so no
 * character is favoured. `alphabet` needs 2 to 256 distinct characters (code points). `length` counts characters, so
 * with an alphabet of emoji the string's `.length` in UTF-16 units is larger.
 * @throws RangeError for a non-positive or non-integer `length`, or an alphabet with fewer than 2 or more than 256
 * characters, or with a repeated character.
 */
export function randomString(length: number, alphabet: string = URL_SAFE_ALPHABET): string {
  if (!Number.isInteger(length) || length < 1) throw new RangeError(`randomString length must be a positive integer, received ${String(length)}.`)
  const symbols = Array.from(alphabet)
  if (symbols.length < 2 || symbols.length > 256) throw new RangeError(`randomString alphabet needs 2 to 256 characters, received ${symbols.length}.`)
  if (new Set(symbols).size !== symbols.length) throw new RangeError('randomString alphabet must not repeat a character.')
  const span = symbols.length
  // Largest multiple of `span` that fits a byte; bytes at or above it are rejected so the modulo is unbiased.
  const limit = 256 - (256 % span)
  // Counts symbols, not UTF-16 units, so an alphabet of astral characters (emoji) still yields `length` characters.
  const out: string[] = []
  while (out.length < length) {
    const bytes = randomBytes(Math.max(16, (length - out.length) * 2))
    for (const byte of bytes) {
      if (byte >= limit) continue
      out.push(symbols[byte % span]!)
      if (out.length === length) break
    }
  }
  return out.join('')
}

/**
 * Compares two values (strings are UTF-8 bytes) in constant time. Both inputs are SHA-256 hashed to fixed 32-byte
 * digests before `timingSafeEqual`, so the time taken does not depend on either input's length; the byte lengths are
 * then compared too. Returns `false` for different lengths without skipping the digest comparison.
 */
export function safeEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  const sameLength = bytesOf(a).byteLength === bytesOf(b).byteLength
  const sameDigest = timingSafeEqual(createHash('sha256').update(bytesOf(a)).digest(), createHash('sha256').update(bytesOf(b)).digest())
  return sameLength && sameDigest
}

/**
 * Hashes a stream of chunks (a file, upload or response body) without buffering it. Accepts an async iterable (including
 * a Node `Readable`) or a web `ReadableStream`. The result equals `hash` of the concatenated chunks.
 */
export function hashStream(source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>, algorithm: HashAlgorithm | undefined, encoding: 'buffer'): Promise<Buffer>
export function hashStream(source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>, algorithm?: HashAlgorithm, encoding?: TextDigest): Promise<string>
export async function hashStream(
  source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  algorithm: HashAlgorithm = 'sha256',
  encoding: Digest = 'hex',
): Promise<string | Buffer> {
  const hasher = createHash(algorithm)
  if (source instanceof ReadableStream) {
    const reader = source.getReader()
    try {
      for (;;) {
        const result = await reader.read()
        if (result.done) break
        hasher.update(result.value)
      }
    } finally {
      reader.releaseLock()
    }
  } else {
    for await (const chunk of source) hasher.update(chunk)
  }
  return encode(hasher.digest(), encoding)
}
