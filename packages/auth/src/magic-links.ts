import { createHash, timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import { defineMigration } from '@factoria-js/database'
import type { Database } from '@factoria-js/database'
import { randomToken } from '@factoria-js/support/crypto'
import type { Migration, MigrationContext } from '@factoria-js/database/contracts'
import type { HttpContext } from '@factoria-js/core'
import type { AuthUser, SessionGuard } from './contracts.ts'

/** Table of the single-use login links. Only a SHA-256 hash of each token is stored. */
export const MAGIC_LINKS_TABLE = 'auth_magic_links'

/** Options of {@link magicLinks}. */
export interface MagicLinksOptions {
  readonly database: () => Database
  /** The session guard that signs the user in when a link is consumed. */
  readonly session: Pick<SessionGuard, 'login'>
  /** Loads the user a consumed link belongs to. `undefined` or `null` refuses the link. */
  readonly findById: (id: string | number) => Promise<AuthUser | undefined | null>
  /** Base URL the link points to, e.g. `https://app.example.com/login/magic`. The token is added as `?token=`. */
  readonly baseUrl: string
  /** Default lifetime of a link, in milliseconds. Default 15 minutes. */
  readonly ttlMs?: number
  /** Clock in epoch milliseconds, for tests. */
  readonly now?: () => number
}

/** Options of `magicLinks.create()`. */
export interface MagicLinkOptions {
  /** Lifetime of this link, in milliseconds. Overrides the default. */
  readonly ttlMs?: number
  /** Where to send the user after sign-in. Must be a path starting with `/` (no scheme, no `//`). */
  readonly redirect?: string
}

/** The link to send, and the plain token inside it (shown once, never stored). */
export interface MagicLink {
  readonly url: string
  readonly token: string
  readonly expiresAt: number
}

/** Result of `consume()`: the user who was signed in, and where to send them. */
export interface MagicLinkConsumed {
  readonly user: AuthUser
  readonly redirect: string
}

/** The SHA-256 hex digest of a token. The database never sees the token itself. */
function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Migration that creates the `auth_magic_links` table. Export it under a new name in your `migrations` map.
 * `token_hash` is the primary key, so a hash can be stored once.
 */
export function magicLinksMigration(table: string = MAGIC_LINKS_TABLE): Migration {
  return defineMigration({
    up: ({ schema }: MigrationContext) => {
      schema.createTable(table, (t) => {
        t.string('token_hash', 64).primary()
        t.string('user_id', 191)
        t.string('redirect', 512)
        t.bigInteger('expires_at')
        t.timestamptz('created_at')
      })
    },
    down: ({ schema }: MigrationContext) => {
      schema.dropTable(table)
    },
  })
}

const invalid = (): FactoriaError => new FactoriaError('FCT_E153', 'This login link is invalid, has expired, or was already used.', { expose: true })

/** Only same-site paths: a relative path that cannot leave the site (`//host` and `/\host` are refused). */
function safeRedirect(path: string): string {
  const hasControl = [...path].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\') || hasControl) {
    throw new FactoriaError('FCT_E024', 'magicLinks: redirect must be a path starting with "/" and not a protocol-relative URL.')
  }
  return path
}

/**
 * Single-use login links for passwordless sign-in. A link carries a random 32-byte token; only its SHA-256 hash is
 * stored, with an expiry. `consume()` deletes the row before signing in, so a second use of the same token finds
 * nothing. Any failure is `FCT_E153`. The module returns the URL and does not send mail: send it with
 * `@factoria-js/mail` (see the README).
 */
export function magicLinks(options: MagicLinksOptions) {
  const table = MAGIC_LINKS_TABLE
  const now = options.now ?? Date.now
  const defaultTtl = options.ttlMs ?? 15 * 60 * 1000
  const db = (): Database => options.database()

  return {
    /** Creates a link for `user`. Older links of the same user stay valid until they expire. */
    async create(user: AuthUser, link: MagicLinkOptions = {}): Promise<MagicLink> {
      const ttl = link.ttlMs ?? defaultTtl
      if (!Number.isInteger(ttl) || ttl < 1) throw new FactoriaError('FCT_E024', 'magicLinks: ttlMs must be a positive integer.')
      const redirect = safeRedirect(link.redirect ?? '/')
      const token = randomToken(32)
      const expiresAt = now() + ttl
      await db().from(table).insert({ token_hash: digest(token), user_id: String(user.id), redirect, expires_at: expiresAt, created_at: new Date(now()).toISOString() })
      const url = `${options.baseUrl}${options.baseUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
      return { url, token, expiresAt }
    },

    /**
     * Consumes the token and signs the user in through the session guard. The row is deleted first, so a concurrent
     * second use cannot succeed. Expired, unknown, used, or unknown-user tokens all give `FCT_E153`.
     */
    async consume(ctx: HttpContext, token: string): Promise<MagicLinkConsumed> {
      if (typeof token !== 'string' || token === '' || token.length > 200) throw invalid()
      const hash = digest(token)
      const row = await db().from(table).where('token_hash', hash).first()
      if (row === undefined) throw invalid()
      // Single use: the link is gone as soon as it is presented, valid or not.
      const deleted = await db().from(table).where('token_hash', hash).delete()
      if (deleted !== 1) throw invalid()
      const expected = Buffer.from(hash, 'hex')
      const stored = Buffer.from(String(row.token_hash), 'hex')
      if (!timingSafeEqual(expected, stored) || Number(row.expires_at) <= now()) throw invalid()
      const user = await options.findById(String(row.user_id))
      if (user === undefined || user === null) throw invalid()
      await options.session.login(ctx, user)
      return { user, redirect: String(row.redirect) }
    },
  }
}
