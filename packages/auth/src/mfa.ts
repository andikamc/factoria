import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { Encrypter, HookEmitter, HttpContext } from '@factoria-js/core'
import { defineMigration } from '@factoria-js/database'
import type { Database } from '@factoria-js/database'
import type { Migration, MigrationContext } from '@factoria-js/database/contracts'
import type { Middleware } from '@factoria-js/http'
import { sessionOf } from '@factoria-js/session'
import type { AuthUser } from './contracts.ts'
import { totp } from './totp.ts'
import type { TotpOptions } from './totp.ts'

declare module '@factoria-js/core' {
  interface Hooks {
    /** A user turned MFA on. Ids only. */
    'auth:mfa-enabled': [event: { readonly userId: string | number; readonly at: number }]
    /** A user passed the second factor of a sign-in. Ids only. */
    'auth:mfa-passed': [event: { readonly userId: string | number; readonly at: number }]
  }
}

/** Table of the second-factor state: one row per user. */
export const MFA_TABLE = 'auth_mfa'

/** Session key that marks the password step as done and the second factor as still owed. */
const PENDING_KEY = 'auth.mfa_pending'
/** Session key set once the second factor has verified for this session. */
const PASSED_KEY = 'auth.mfa_passed'

/** Recovery codes issued per enrolment. */
const RECOVERY_CODE_COUNT = 10

const invalid = (): FactoriaError => new FactoriaError('FCT_E151', 'The code is not valid. Check the code and try again.', { expose: true })

/** Options of {@link totpMfa}. */
export interface TotpMfaOptions {
  readonly database: () => Database
  /** Encrypts the TOTP secret at rest, bound to the `auth.mfa` purpose. Usually `container.make(EncrypterToken)`. */
  readonly encrypter: Encrypter | (() => Encrypter)
  /** Optional, for the audit log. Receives ids only, never secrets. */
  readonly hooks?: HookEmitter
  /** Clock in epoch milliseconds, for tests. */
  readonly now?: () => number
  /** Verification options passed to `totp.verify` (digits, period, window). */
  readonly verify?: Omit<TotpOptions, 'now'>
}

/** The MFA state of a user, without the secret. */
export interface MfaStatus {
  readonly enrolled: boolean
  /** Recovery codes still unused. */
  readonly recoveryCodesLeft: number
}

/** The result of starting enrolment: show `uri` as a QR code and keep `recoveryCodes` for the user once. */
export interface MfaEnrolment {
  readonly secret: string
  readonly uri: string
  readonly recoveryCodes: readonly string[]
}

/** Stored hash of a recovery code: SHA-256, because a code is 80 random bits and needs no slow hash. */
function digestCode(code: string): string {
  return createHash('sha256').update(`factoria.mfa.recovery\u0000${code.replace(/-/g, '').toUpperCase()}`).digest('hex')
}

function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Recovery code shown to the user: 10 random bytes in base32-like groups, e.g. `K7QZ-4M2P-9XW3`. */
function newRecoveryCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'
  const bytes = randomBytes(12)
  let code = ''
  for (let index = 0; index < 12; index++) code += alphabet[bytes[index]! % alphabet.length]
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`
}

/**
 * Migration that creates the `auth_mfa` table. Export it under a new name in your `migrations` map. Stored per user:
 * the encrypted TOTP secret, the last accepted time step (replay protection), and one hashed row per recovery code.
 */
export function totpMfaMigration(table: string = MFA_TABLE): Migration {
  return defineMigration({
    up: ({ schema }: MigrationContext) => {
      schema
        .createTable(table, (t) => {
          t.string('user_id', 191).primary()
          t.text('secret_encrypted')
          t.bigInteger('last_step').default(-1)
          t.boolean('enabled').default(false)
          t.timestamptz('created_at')
        })
        .createTable(`${table}_recovery_codes`, (t) => {
          t.bigIncrements('id')
          t.string('user_id', 191)
          t.string('code_hash', 64)
          t.boolean('used').default(false)
        })
        .createIndex(`${table}_recovery_codes`, ['user_id'], { name: `${table}_recovery_codes_user` })
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable(`${table}_recovery_codes`).dropTable(table)
    },
  })
}

/**
 * Two-factor sign-in with TOTP (RFC 6238) and single-use recovery codes. Secrets are encrypted with the app's
 * Encrypter, recovery codes are stored as SHA-256 digests, and a code's time step is recorded so the same code
 * cannot be used twice. Failures are `FCT_E151`.
 *
 * Wire it after a password (or any) login: `mfa.begin(ctx, user)` marks the session as owing a second factor, and
 * `requireMfa()` refuses the request until `mfa.verify(ctx, user, code)` passes.
 *
 * Rate limiting: put `attemptLimiter` from `@factoria-js/security` in front of `verify`, keyed by the user id, so
 * repeated wrong codes lock the attempt out.
 */
export function totpMfa(options: TotpMfaOptions) {
  const table = MFA_TABLE
  const codesTable = `${table}_recovery_codes`
  const now = options.now ?? Date.now
  const encrypter = (): Encrypter => (typeof options.encrypter === 'function' ? options.encrypter() : options.encrypter)
  const purpose = 'auth.mfa'
  const db = (): Database => options.database()

  const row = async (userId: string | number) => db().from(table).where('user_id', String(userId)).first()

  const useRecoveryCode = async (userId: string | number, code: string): Promise<boolean> => {
    const digest = digestCode(code)
    const candidates = await db().from(codesTable).where('user_id', String(userId)).where('used', false).get()
    // Every candidate is compared, so the time taken does not depend on which row matches.
    let hit: (typeof candidates)[number] | undefined
    for (const candidate of candidates) {
      if (sameDigest(String(candidate.code_hash), digest) && hit === undefined) hit = candidate
    }
    if (hit === undefined) return false
    const updated = await db().from(codesTable).where('id', hit.id as number).where('used', false).update({ used: true })
    return updated === 1
  }

  return {
    /** Starts enrolment: returns the secret, its URI and the recovery codes. Nothing is enabled until `confirm()`. */
    async enrol(user: AuthUser, account: string, issuer: string): Promise<MfaEnrolment> {
      const secret = totp.generateSecret()
      const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => newRecoveryCode())
      const encrypted = encrypter().encrypt(secret, purpose)
      const userId = String(user.id)
      await db().from(table).where('user_id', userId).delete()
      await db().from(table).insert({ user_id: userId, secret_encrypted: encrypted, last_step: -1, enabled: false, created_at: new Date(now()).toISOString() })
      await db().from(codesTable).where('user_id', userId).delete()
      await db().from(codesTable).insert(recoveryCodes.map((code) => ({ user_id: userId, code_hash: digestCode(code), used: false })))
      return { secret, uri: totp.uri({ secret, account, issuer }), recoveryCodes }
    },

    /** Turns MFA on after the user proves they scanned the secret: a valid code is required. */
    async confirm(user: AuthUser, code: string): Promise<void> {
      const record = await row(user.id)
      if (record === undefined) throw invalid()
      const secret = encrypter().decrypt(String(record.secret_encrypted), purpose)
      const step = totp.verify(secret, code, { ...options.verify, now: now() })
      if (step === undefined) throw invalid()
      await db().from(table).where('user_id', String(user.id)).update({ enabled: true, last_step: step })
      await options.hooks?.emit('auth:mfa-enabled', { userId: user.id, at: now() })
    },

    /** Whether the user has MFA turned on, and how many recovery codes are left. */
    async status(user: AuthUser): Promise<MfaStatus> {
      const record = await row(user.id)
      const left = await db().from(codesTable).where('user_id', String(user.id)).where('used', false).count()
      return { enrolled: record !== undefined && Boolean(record.enabled), recoveryCodesLeft: left }
    },

    /** Turns MFA off and deletes the secret and all recovery codes. */
    async disable(user: AuthUser): Promise<void> {
      await db().from(table).where('user_id', String(user.id)).delete()
      await db().from(codesTable).where('user_id', String(user.id)).delete()
    },

    /**
     * Marks the session as owing a second factor for `user`. Call it right after the password check, before any
     * data is shown. A user without MFA on is signed in straight away and this does nothing.
     */
    async begin(ctx: HttpContext, user: AuthUser): Promise<boolean> {
      const record = await row(user.id)
      if (record === undefined || !record.enabled) return false
      const session = sessionOf(ctx)
      session.put(PENDING_KEY, String(user.id))
      session.forget(PASSED_KEY)
      return true
    },

    /**
     * Checks a TOTP code or a recovery code for the pending sign-in. A TOTP code is refused when its time step is
     * not later than the last one accepted (replay). A recovery code is consumed on use. Passing clears the pending
     * state and marks the session as passed.
     */
    async verify(ctx: HttpContext, user: AuthUser, code: string): Promise<void> {
      const session = sessionOf(ctx)
      if (session.get<string>(PENDING_KEY) !== String(user.id)) throw invalid()
      const record = await row(user.id)
      if (record === undefined || !record.enabled) throw invalid()
      const cleaned = code.trim()
      const isTotp = /^\d{6}$/.test(cleaned)
      let passed = false
      if (isTotp) {
        const secret = encrypter().decrypt(String(record.secret_encrypted), purpose)
        const step = totp.verify(secret, cleaned, { ...options.verify, now: now() })
        // Replay protection: a time step once accepted (or older) cannot be used again.
        if (step !== undefined && step > Number(record.last_step)) {
          const claimed = await db().from(table).where('user_id', String(user.id)).where('last_step', '<', step).update({ last_step: step })
          passed = claimed === 1
        }
      } else {
        passed = await useRecoveryCode(user.id, cleaned)
      }
      if (!passed) throw invalid()
      session.forget(PENDING_KEY)
      session.put(PASSED_KEY, String(user.id))
      await options.hooks?.emit('auth:mfa-passed', { userId: user.id, at: now() })
    },

    /** True when the session has passed its second factor for `user`. */
    passed(ctx: HttpContext, user: AuthUser): boolean {
      return sessionOf(ctx).get<string>(PASSED_KEY) === String(user.id)
    },
  }
}

/** Dropped from the session when the second factor is not passed, so a stale pending state never grants access. */
export const MFA_SESSION_KEYS = Object.freeze({ pending: PENDING_KEY, passed: PASSED_KEY })

/**
 * Middleware that answers FCT_E151 (401) until the second factor of the current session passed. Put it after the
 * `auth` middleware. A user without MFA on passes through.
 */
export function requireMfa(mfa: ReturnType<typeof totpMfa>): Middleware {
  return async (ctx, next) => {
    const user = ctx.auth.user
    const status = await mfa.status(user)
    if (!status.enrolled) return next()
    if (!mfa.passed(ctx, user)) {
      throw new FactoriaError('FCT_E151', 'A second factor is required: enter your authenticator code or a recovery code.', { expose: true })
    }
    return next()
  }
}
