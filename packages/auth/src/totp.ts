import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Time-based one-time passwords (RFC 6238) over HMAC-SHA1 (RFC 4226), the default every authenticator app supports.
 * Secrets and codes are plain strings here; encrypting the secret at rest is the caller's job (see `totpMfa`).
 */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** Options of `totp.code()` and `totp.verify()`. */
export interface TotpOptions {
  /** Digits in a code, 6 to 8. Default 6. */
  readonly digits?: number
  /** Seconds per time step. Default 30. */
  readonly period?: number
  /** Epoch milliseconds. Default `Date.now()`. */
  readonly now?: number
  /** Time steps accepted on each side of the current one, for clock drift. Default 1. */
  readonly window?: number
}

/** Options of `totp.uri()`. */
export interface TotpUriOptions {
  /** Base32 secret, as `totp.generateSecret()` returns it. */
  readonly secret: string
  /** The account the app shows, usually an email address. */
  readonly account: string
  /** The service name the app shows next to the code. */
  readonly issuer: string
}

/** Base32 (RFC 4648, no padding) of `bytes`. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31]
  return out
}

/** Bytes of a base32 string. Whitespace and `=` padding are ignored, letter case is not significant; any other character throws. */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, '').toUpperCase()
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const char of clean) {
    const index = BASE32.indexOf(char)
    if (index < 0) throw new TypeError('Invalid base32 secret.')
    value = ((value << 5) | index) & 0xffff
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

function hotp(key: Buffer, counter: number, digits: number): string {
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const hmac = createHmac('sha1', key).update(message).digest()
  const offset = hmac[hmac.length - 1]! & 0x0f
  const binary = ((hmac[offset]! & 0x7f) << 24) | (hmac[offset + 1]! << 16) | (hmac[offset + 2]! << 8) | hmac[offset + 3]!
  return String(binary % 10 ** digits).padStart(digits, '0')
}

function resolved(options: TotpOptions): Required<TotpOptions> {
  const digits = options.digits ?? 6
  const period = options.period ?? 30
  const window = options.window ?? 1
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new RangeError('TOTP digits must be 6, 7 or 8.')
  if (!Number.isInteger(period) || period < 1) throw new RangeError('TOTP period must be a positive integer of seconds.')
  if (!Number.isInteger(window) || window < 0) throw new RangeError('TOTP window must be a non-negative integer.')
  return { digits, period, window, now: options.now ?? Date.now() }
}

/** TOTP helpers: `generateSecret`, `uri`, `code` and `verify`. */
export const totp = Object.freeze({
  /** A new secret: 20 random bytes (the RFC 4226 recommendation for SHA-1), base32 encoded. */
  generateSecret(): string {
    return base32Encode(randomBytes(20))
  },

  /** The `otpauth://totp/` URI to show as a QR code or to open in an authenticator app. */
  uri({ secret, account, issuer }: TotpUriOptions): string {
    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
    const params = [
      ['secret', secret],
      ['issuer', issuer],
      ['algorithm', 'SHA1'],
      ['digits', '6'],
      ['period', '30'],
    ] as const
    return `otpauth://totp/${label}?${params.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&')}`
  },

  /** The code for `secret` at `options.now`. Used by tests and by apps that show the current code. */
  code(secret: string, options: TotpOptions = {}): string {
    const { digits, period, now } = resolved(options)
    return hotp(base32Decode(secret), Math.floor(now / 1000 / period), digits)
  },

  /**
   * Checks `code` against the steps within `window` of now. Returns the matched time step, or `undefined` when no
   * step matches. Every candidate is compared in constant time and none is skipped after a match. The caller keeps
   * the returned step to refuse a second use of the same code (replay protection).
   */
  verify(secret: string, code: string, options: TotpOptions = {}): number | undefined {
    const { digits, period, window, now } = resolved(options)
    if (!/^\d+$/.test(code) || code.length !== digits) return undefined
    const key = base32Decode(secret)
    const step = Math.floor(now / 1000 / period)
    const supplied = Buffer.from(code)
    let matched: number | undefined
    for (let offset = -window; offset <= window; offset++) {
      const candidate = step + offset
      if (candidate < 0) continue
      const expected = Buffer.from(hotp(key, candidate, digits))
      if (timingSafeEqual(expected, supplied) && matched === undefined) matched = candidate
    }
    return matched
  },
})
