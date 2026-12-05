/**
 * Hashing, HMAC, random values and constant-time comparison, on `node:crypto` only.
 *
 * `sha1` and `md5` exist for interop (checksums, TOTP) and are never for security: a password, a token or a
 * signature uses `sha256` or stronger.
 */
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto'
import { Readable } from 'node:stream'

/** The output form of a hash, HMAC or random token: a string in that encoding, or the raw `Buffer`. */
export type DigestEncoding = 'hex' | 'base64' | 'base64url' | 'latin1' | 'buffer'

/**
 * A digest algorithm `node:crypto` provides. `sha1` and `md5` exist for interop (a checksum, a TOTP) and are never
 * for security: a token, a password hash and a signature use `sha256` or stronger.
 */
export type HashAlgorithm = 'sha256' | 'sha384' | 'sha512' | 'sha1' | 'md5'

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data
}

function encode(digest: Uint8Array, encoding: DigestEncoding): string | Buffer {
  const buffer = Buffer.from(digest.buffer, digest.byteOffset, digest.byteLength)
  return encoding === 'buffer' ? buffer : buffer.toString(encoding)
}

/** Hashes a string (UTF-8) or bytes. The default encoding is `hex`; `buffer` returns a `Buffer`. */
export function hash(algorithm: HashAlgorithm, data: string | Uint8Array, encoding: DigestEncoding = 'hex'): string | Buffer {
  return encode(createHash(algorithm).update(toBytes(data)).digest(), encoding)
}

/** `hash('sha256', …)`, which is the one call most code needs. */
export function sha256(data: string | Uint8Array, encoding: DigestEncoding = 'hex'): string | Buffer {
  return hash('sha256', data, encoding)
}

/** Computes an HMAC. `sha1` is for interop (for example TOTP) only; sign with `sha256` or stronger. */
export function hmac(algorithm: HashAlgorithm, key: string | Uint8Array, data: string | Uint8Array, encoding: DigestEncoding = 'hex'): string | Buffer {
  return encode(createHmac(algorithm, toBytes(key)).update(toBytes(data)).digest(), encoding)
}

/**
 * Hashes an async iterable, a Node `Readable` or a web `ReadableStream` without buffering it, so a multi-gigabyte
 * upload can be hashed in one pass. The default algorithm is `sha256`.
 */
export async function hashStream(source: AsyncIterable<Uint8Array> | Readable | ReadableStream<Uint8Array>, algorithm: HashAlgorithm = 'sha256', encoding: DigestEncoding = 'hex'): Promise<string | Buffer> {
  const digest = createHash(algorithm)
  const iterable = asIterable(source)
  for await (const chunk of iterable) digest.update(chunk)
  return encode(digest.digest(), encoding)
}

function asIterable(source: AsyncIterable<Uint8Array> | Readable | ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  if (source instanceof Readable) return source as AsyncIterable<Uint8Array>
  if (typeof (source as ReadableStream<Uint8Array>).getReader === 'function') {
    return {
      async *[Symbol.asyncIterator]() {
        const reader = (source as ReadableStream<Uint8Array>).getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done === true) return
            yield value
          }
        } finally {
          reader.releaseLock()
        }
      },
    }
  }
  return source as AsyncIterable<Uint8Array>
}

/**
 * A random token of `bytes` bytes (1 to 1024), as `base64url` by default. The upper bound keeps a mistyped size
 * from allocating gigabytes; base64url has no characters that need escaping in a URL or a header.
 */
export function randomToken(bytes = 32, encoding: 'base64url' | 'hex' = 'base64url'): string {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024) throw new RangeError(`bytes must be an integer from 1 to 1024, got ${bytes}`)
  return randomBytes(bytes).toString(encoding)
}

const DEFAULT_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/**
 * A random string of `length` characters drawn without bias from `alphabet` (default: 64 URL-safe characters).
 * The alphabet needs 2 to 256 distinct characters. `randomInt` is used rather than a modulo, so every character
 * is equally likely.
 */
export function randomString(length: number, alphabet = DEFAULT_ALPHABET): string {
  if (!Number.isInteger(length) || length < 0) throw new RangeError(`length must be a non-negative integer, got ${length}`)
  const characters = [...new Set(alphabet)]
  if (characters.length < 2 || characters.length > 256) {
    throw new RangeError(`alphabet must have 2 to 256 distinct characters, got ${characters.length}`)
  }
  let result = ''
  for (let index = 0; index < length; index++) result += characters[randomInt(characters.length)]
  return result
}

let lastUuidMs = -1
let lastUuidCounter = 0

/**
 * A UUIDv7 that is monotonic within the process: ids sort in creation order as strings, even within one
 * millisecond. `crypto.randomUUIDv7()` is not monotonic, so two ids made in the same millisecond can come out of
 * order; this keeps a 12-bit counter in the `rand_a` field and rolls it into the next millisecond on overflow.
 */
export function uuidv7(): string {
  let ms = Date.now()
  if (ms === lastUuidMs) {
    lastUuidCounter++
    if (lastUuidCounter > 0xfff) {
      // The 12-bit counter is full: move the clock forward by a millisecond so the order is still correct.
      ms++
      lastUuidMs = ms
      lastUuidCounter = 0
    }
  } else {
    lastUuidMs = ms
    lastUuidCounter = 0
  }
  const bytes = randomBytes(16)
  // 48-bit big-endian timestamp.
  bytes[0] = (ms / 2 ** 40) & 0xff
  bytes[1] = (ms / 2 ** 32) & 0xff
  bytes[2] = (ms / 2 ** 24) & 0xff
  bytes[3] = (ms / 2 ** 16) & 0xff
  bytes[4] = (ms / 2 ** 8) & 0xff
  bytes[5] = ms & 0xff
  // Version 7 in the high nibble of byte 6, and the 12-bit counter in the rest of it plus byte 7.
  bytes[6] = 0x70 | ((lastUuidCounter >> 8) & 0x0f)
  bytes[7] = lastUuidCounter & 0xff
  // RFC 4122 variant in the top two bits of byte 8.
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Compares two values in constant time. Both inputs are hashed to fixed-size digests before the comparison, so the
 * time taken does not depend on their lengths, and values of different lengths can be compared safely.
 */
export function safeEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  const left = createHash('sha256').update(toBytes(a)).digest()
  const right = createHash('sha256').update(toBytes(b)).digest()
  return timingSafeEqual(left, right)
}
