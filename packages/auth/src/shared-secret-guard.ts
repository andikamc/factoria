import { createHash, timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { AuthUser, Guard, SharedSecretGuardOptions } from './contracts.ts'

const MIN_SECRET_LENGTH = 32

const digestOf = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/**
 * Guard that authenticates requests whose `header` equals `secret`, using a constant-time comparison
 * of SHA-256 digests so neither content nor secret length leaks through timing.
 *
 * Refuses to be built with `FCT_E024` when `header` is empty or `secret` is empty or shorter than 32 characters.
 * Never logs or exposes the header value or secret.
 */
export function sharedSecretGuard<U extends AuthUser = AuthUser>(options: SharedSecretGuardOptions<U>): Guard {
  const header = typeof options.header === 'string' ? options.header.trim() : ''
  if (header === '') {
    throw new FactoriaError('FCT_E024', '[@factoria-js/auth] sharedSecretGuard header must be a non-empty header name.')
  }
  if (typeof options.secret !== 'string' || options.secret.length < MIN_SECRET_LENGTH) {
    throw new FactoriaError('FCT_E024', `[@factoria-js/auth] sharedSecretGuard secret must be at least ${MIN_SECRET_LENGTH} characters.`)
  }
  // Pre-hash the expected secret so the raw secret is not kept in closure and comparisons always hash 32-byte digests.
  const expectedDigest = digestOf(options.secret)
  const user = options.user
  const abilities = Object.freeze([...(options.abilities ?? [])])

  return {
    kind: 'shared-secret',
    async authenticate(ctx) {
      const presented = ctx.headers.get(header)
      if (presented === null || presented === '') return undefined
      const givenDigest = digestOf(presented)
      if (!timingSafeEqual(givenDigest, expectedDigest)) return undefined
      return { user, abilities }
    },
  }
}
