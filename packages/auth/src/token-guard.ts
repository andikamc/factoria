import { createHash, timingSafeEqual } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Database } from '@factoria-js/database'
import { randomToken } from '@factoria-js/support/crypto'
import type { ApiTokenInfo, ApiTokenRecord, AuthUser, CreatedToken, CreateTokenOptions, GuardDependencies, PruneExpiredOptions, TokenGuard, TokenGuardOptions } from './contracts.ts'

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
/** `fct_<id>.<secret>`: id 16 and secret 43 base64url characters. */
const TOKEN_PATTERN = /^fct_([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/
/** `last_used_at` is refreshed at most this often, so reading with a token is not a write per request. */
const TOUCH_INTERVAL_MS = 60_000

/**
 * SHA-256 is the right hash here, and a slow password hash (Argon2) is the wrong one: an API token is
 * 256 random bits, so there is nothing to brute-force or look up in a dictionary, and the hash is checked
 * on every API request, where Argon2's cost would be a self-inflicted denial of service.
 */
const sha256 = (secret: string): Buffer => createHash('sha256').update(secret).digest()

const unavailable = (action: string, cause: unknown): FactoriaError => new FactoriaError('FCT_E090', `The API token store failed to ${action}.`, { cause })

function parseAbilities(raw: unknown): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw))
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function toRecord(row: Record<string, unknown>): ApiTokenRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    abilities: parseAbilities(row.abilities),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? undefined : Number(row.last_used_at),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? undefined : Number(row.expires_at),
    createdAt: Number(row.created_at),
  }
}

function bearer(ctx: HttpContext): string | undefined {
  const header = ctx.headers.get('authorization')
  if (header === null) return undefined
  const match = /^Bearer +(\S+)$/i.exec(header)
  return match?.[1]
}

/**
 * Guard for API clients: `Authorization: Bearer fct_<id>.<secret>`.
 *
 * Tokens live in `factoria_api_tokens(id, user_id, name, token_hash, abilities, last_used_at, expires_at, created_at)`,
 * created on first use. Only a SHA-256 of the secret is stored, so a leaked table cannot be replayed,
 * and the hash is compared in constant time. Unknown, malformed, expired and orphaned tokens are all
 * the same answer (unauthenticated), so a client cannot tell them apart.
 */
export function tokenGuard<U extends AuthUser = AuthUser>(options: TokenGuardOptions<U>): TokenGuard<U> {
  const table = options.table ?? 'factoria_api_tokens'
  if (!IDENTIFIER.test(table)) throw new FactoriaError('FCT_E090', `Token table name "${table}" must be a plain identifier.`)
  const now = options.now ?? Date.now
  let attached: (() => Database) | undefined
  let ready: Promise<void> | undefined

  const connection = (): Database => {
    const source = options.database
    if (source !== undefined) return typeof source === 'function' ? source() : source
    if (attached === undefined) throw new FactoriaError('FCT_E090', 'The token guard has no database. Install the auth() plugin with the database() plugin, or pass { database }.')
    return attached()
  }

  const ensureTable = (): Promise<void> => {
    ready ??= connection()
      .rawQuery(
        `create table if not exists ${table} (id varchar(32) primary key, user_id varchar(255) not null, name varchar(255) not null, ` +
          'token_hash varchar(64) not null, abilities text not null, last_used_at bigint, expires_at bigint, created_at bigint not null)',
      )
      .then(
        () => undefined,
        (error: unknown) => {
          ready = undefined
          throw unavailable('create its table', error)
        },
      )
    return ready
  }

  return {
    kind: 'token',
    attach(dependencies: GuardDependencies) {
      attached = dependencies.database
      // A new binding may be a different database (a restarted app, a test): create the table there too.
      ready = undefined
    },
    async authenticate(ctx) {
      const presented = bearer(ctx)
      if (presented === undefined) return undefined
      const match = TOKEN_PATTERN.exec(presented)
      if (match === null) return undefined
      const [, id, secret] = match as unknown as [string, string, string]
      await ensureTable()
      let row
      try {
        row = await connection().from(table).where('id', id).first()
      } catch (error) {
        throw unavailable('read a token', error)
      }
      if (row === undefined) return undefined
      const stored = Buffer.from(String(row.token_hash), 'hex')
      const given = sha256(secret)
      if (stored.length !== given.length || !timingSafeEqual(stored, given)) return undefined
      const at = now()
      const expiresAt = row.expires_at === null || row.expires_at === undefined ? undefined : Number(row.expires_at)
      if (expiresAt !== undefined && expiresAt <= at) return undefined
      const owner = String(row.user_id)
      const user = options.provider === undefined ? { id: owner } : await options.provider.findById(owner)
      if (user === undefined || user === null) return undefined
      const lastUsed = row.last_used_at === null || row.last_used_at === undefined ? 0 : Number(row.last_used_at)
      if (at - lastUsed >= TOUCH_INTERVAL_MS) {
        // Bookkeeping only: failing to record usage must not fail an otherwise valid request.
        await connection().from(table).where('id', id).update({ last_used_at: at }).catch(() => 0)
      }
      const abilities = parseAbilities(row.abilities)
      const token: ApiTokenInfo = { id, name: String(row.name), abilities, expiresAt }
      return { user, abilities, token }
    },
    async createToken(user: U, create: CreateTokenOptions): Promise<CreatedToken> {
      await ensureTable()
      // An id starting with `-` would be read as a flag by `fct auth:token:revoke <id>`, so it is redrawn.
      let id = randomToken(12)
      while (id.startsWith('-')) id = randomToken(12)
      const secret = randomToken(32)
      const expiresAt = create.expiresAt === undefined ? undefined : create.expiresAt instanceof Date ? create.expiresAt.getTime() : create.expiresAt
      const abilities = [...create.abilities]
      try {
        await connection()
          .from(table)
          .insert({
            id,
            user_id: String(user.id),
            name: create.name,
            token_hash: sha256(secret).toString('hex'),
            abilities: JSON.stringify(abilities),
            last_used_at: null,
            expires_at: expiresAt ?? null,
            created_at: now(),
          })
      } catch (error) {
        throw unavailable('save a token', error)
      }
      return { plainText: `fct_${id}.${secret}`, token: { id, name: create.name, abilities, expiresAt } }
    },
    async revokeToken(id) {
      await ensureTable()
      return (await connection().from(table).where('id', id).delete()) > 0
    },
    async revokeOwnedToken(id, owner) {
      await ensureTable()
      try {
        return (await connection().from(table).where('id', id).where('user_id', String(owner.id)).delete()) > 0
      } catch (error) {
        throw unavailable('revoke a token', error)
      }
    },
    async revokeAllTokens(user) {
      await ensureTable()
      return connection().from(table).where('user_id', String(user.id)).delete()
    },
    async listTokens(user) {
      await ensureTable()
      try {
        const rows = await connection()
          .from(table)
          .select('id', 'user_id', 'name', 'abilities', 'last_used_at', 'expires_at', 'created_at')
          .where('user_id', String(user.id))
          .orderBy('created_at', 'asc')
          .get()
        return rows.map((row) => toRecord(row))
      } catch (error) {
        throw unavailable('list tokens', error)
      }
    },
    async findToken(id) {
      await ensureTable()
      let row: Record<string, unknown> | undefined
      try {
        row = await connection()
          .from(table)
          .select('id', 'user_id', 'name', 'abilities', 'last_used_at', 'expires_at', 'created_at')
          .where('id', id)
          .first()
      } catch (error) {
        throw unavailable('find a token', error)
      }
      return row === undefined ? undefined : toRecord(row)
    },
    async pruneExpired(input?: number | Date | PruneExpiredOptions) {
      await ensureTable()
      const pruneOptions: PruneExpiredOptions = input !== undefined && typeof input === 'object' && !(input instanceof Date) ? input : { before: input }
      const at = pruneOptions.before ?? now()
      const cutoff = at instanceof Date ? at.getTime() : at
      if (!Number.isFinite(cutoff)) throw new FactoriaError('FCT_E090', 'The pruneExpired cutoff must be a finite timestamp or Date.')
      let query = connection().from(table).whereNotNull('expires_at').where('expires_at', '<=', cutoff)
      if (pruneOptions.user !== undefined) query = query.where('user_id', String(pruneOptions.user.id))
      try {
        return await query.delete()
      } catch (error) {
        throw unavailable('prune expired tokens', error)
      }
    },
  }
}
