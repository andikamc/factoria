import { timingSafeEqual, createHash } from 'node:crypto'
import { FactoriaError, createHasher } from '@factoria-js/core'
import type { Hasher, HttpContext } from '@factoria-js/core'
import type { Database } from '@factoria-js/database'
import { randomToken } from '@factoria-js/support/crypto'
import type { AuthUser, SessionGuard } from './contracts.ts'

/** A user with a stored Argon2id password hash. */
export interface PasswordUser extends AuthUser {
  readonly email: string
  readonly passwordHash: string
}

export interface PasswordProvider<U extends PasswordUser> {
  findByEmail(email: string): Promise<U | undefined | null>
  /** Called when the stored hash used weaker parameters than today's: store the new one. */
  updatePasswordHash(user: U, hash: string): Promise<void>
}

export interface PasswordAuthOptions<U extends PasswordUser> {
  readonly provider: PasswordProvider<U>
  /** Only `login()` is used. A session guard for a supertype of the provider's user is accepted without a cast. */
  readonly session: Pick<SessionGuard<U>, 'login'>
  /** Default: core's Argon2id hasher. */
  readonly hasher?: Hasher
}

const digest = (token: string): string => createHash('sha256').update(token).digest('hex')

/**
 * Password sign-in with Argon2id from core. Hashes are upgraded on login when the cost
 * parameters changed. The same error is thrown for an unknown email and a wrong password.
 */
export function passwordAuth<U extends PasswordUser>(options: PasswordAuthOptions<U>) {
  const hasher = options.hasher ?? createHasher()
  // Unknown emails verify against a dummy hash made by this instance's own hasher, so they cost
  // the same as a real check. Created eagerly so the first unknown email is not slower.
  const dummyHash = hasher.make(randomToken(16, 'hex'))
  dummyHash.catch(() => {}) // a failure surfaces in attempt(), not as an unhandled rejection
  return {
    hash: (password: string) => hasher.make(password),

    async attempt(ctx: HttpContext, email: string, password: string): Promise<U> {
      const normalized = email.trim().toLowerCase()
      const user = normalized === '' ? undefined : await options.provider.findByEmail(normalized)
      if (user === undefined || user === null) {
        await hasher.verify(await dummyHash, password)
        throw new FactoriaError('FCT_E093', 'These credentials do not match our records.', { expose: true })
      }
      const result = await hasher.verifyAndRehash(user.passwordHash, password)
      if (!result.valid) throw new FactoriaError('FCT_E093', 'These credentials do not match our records.', { expose: true })
      if (result.rehashed !== undefined) await options.provider.updatePasswordHash(user, result.rehashed)
      // login() regenerates the session id (session fixation).
      await options.session.login(ctx, user)
      return user
    },
  }
}

export interface PasswordResetOptions {
  readonly database: () => Database
  /** Default `factoria_password_resets`. */
  readonly table?: string
  /** Default 60 minutes. */
  readonly ttlMs?: number
  readonly now?: () => number
}

/**
 * Password reset tokens: 32 random bytes shown once (in the mail link), stored as SHA-256, valid
 * once and for `ttlMs`. Creating a new token invalidates older ones for the same email.
 */
export function passwordResets(options: PasswordResetOptions) {
  const table = options.table ?? 'factoria_password_resets'
  const ttlMs = options.ttlMs ?? 60 * 60 * 1000
  const now = options.now ?? Date.now
  let ensured: Promise<void> | undefined
  const ensure = (): Promise<void> => {
    ensured ??= (async () => {
      const db = options.database()
      if (await db.schema.hasTable(table)) return
      const q = (name: string): string => db.dialect.quoteIdentifier(name)
      await db.rawQuery(`create table ${q(table)} (${q('email')} varchar(255) primary key, ${q('token_hash')} varchar(64) not null, ${q('expires_at')} bigint not null)`)
    })()
    return ensured
  }
  return {
    /** Returns the plain token to put in the reset link. */
    async create(email: string): Promise<string> {
      await ensure()
      const db = options.database()
      const normalized = email.trim().toLowerCase()
      const token = randomToken(32)
      await db.from(table).where('email', normalized).delete()
      await db.from(table).insert({ email: normalized, token_hash: digest(token), expires_at: now() + ttlMs })
      return token
    },

    /** True once per valid token; the token is consumed. */
    async consume(email: string, token: string): Promise<boolean> {
      await ensure()
      const db = options.database()
      const normalized = email.trim().toLowerCase()
      const row = await db.from(table).where('email', normalized).first()
      if (row === undefined) return false
      const expected = Buffer.from(String(row.token_hash), 'hex')
      const actual = Buffer.from(digest(token), 'hex')
      const valid = expected.length === actual.length && timingSafeEqual(expected, actual) && Number(row.expires_at) > now()
      if (valid) await db.from(table).where('email', normalized).delete()
      return valid
    },
  }
}
