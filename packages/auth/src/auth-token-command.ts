import type { Guard, TokenGuard } from './contracts.ts'

const MS_PER_DAY = 86_400_000

/** True when `guard` implements the {@link TokenGuard} lifecycle methods (`createToken`, `revokeToken`, `pruneExpired`). */
export function isTokenGuard(guard: Guard): guard is TokenGuard {
  if (guard.kind !== 'token') return false
  const candidate = guard as Partial<TokenGuard>
  return (
    typeof candidate.createToken === 'function' &&
    typeof candidate.revokeToken === 'function' &&
    typeof candidate.pruneExpired === 'function'
  )
}

/** Declared flags of `fct auth:token:create`. */
export const AUTH_TOKEN_CREATE_FLAGS = {
  user: { type: 'string', description: 'The user id that owns the token (required)' },
  name: { type: 'string', description: 'A label for the token (default "cli")' },
  abilities: { type: 'string', description: 'Comma-separated abilities, e.g. read,write (default none)' },
  'expires-days': { type: 'number', description: 'Days until the token expires (default: never expires)' },
  guard: { type: 'string', description: 'Token guard name when multiple token guards are configured' },
} as const

/** Declared positional arguments of `fct auth:token:revoke`. */
export const AUTH_TOKEN_REVOKE_ARGS = [
  { name: 'id', description: 'The token id to revoke', required: true },
] as const

/** Declared flags of `fct auth:token:revoke`. */
export const AUTH_TOKEN_REVOKE_FLAGS = {
  guard: { type: 'string', description: 'Token guard name when multiple token guards are configured' },
} as const

/** Declared flags of `fct auth:token:prune`. */
export const AUTH_TOKEN_PRUNE_FLAGS = {
  guard: { type: 'string', description: 'Token guard name when multiple token guards are configured' },
} as const

export interface AuthTokenOutput {
  line(text?: string): void
  success(text: string): void
  error(text: string): void
  result(data: unknown): void
}

export interface AuthTokenCreateContext {
  readonly flags: {
    readonly user?: string
    readonly name?: string
    readonly abilities?: string
    readonly 'expires-days'?: number
    readonly guard?: string
  }
  readonly output: AuthTokenOutput
  app?(): Promise<unknown>
}

export interface AuthTokenRevokeContext {
  readonly args: Readonly<Record<string, string | string[] | undefined>>
  readonly flags: { readonly guard?: string }
  readonly output: AuthTokenOutput
  app?(): Promise<unknown>
}

export interface AuthTokenPruneContext {
  readonly flags: { readonly guard?: string }
  readonly output: AuthTokenOutput
  app?(): Promise<unknown>
}

function selectTokenGuard(
  guards: Readonly<Record<string, TokenGuard>>,
  defaultGuard: string,
  requested: string | undefined,
  output: AuthTokenOutput,
): TokenGuard | undefined {
  const name = requested?.trim() || defaultGuard
  const guard = Object.hasOwn(guards, name) ? guards[name] : undefined
  if (guard === undefined) {
    output.error(`Unknown token guard "${name}". Available: ${Object.keys(guards).join(', ')}.`)
    return undefined
  }
  return guard
}

/**
 * `fct auth:token:create --user <id> [--name] [--abilities a,b] [--expires-days n]`: creates an API token
 * through the configured token guard and prints the plain token once, on stdout only.
 */
export async function runAuthTokenCreate(
  context: AuthTokenCreateContext,
  guards: Readonly<Record<string, TokenGuard>>,
  defaultGuard: string,
  now: () => number = Date.now,
): Promise<number> {
  const userId = context.flags.user?.trim() ?? ''
  if (userId === '') {
    context.output.error('Missing required flag: --user.')
    return 1
  }
  if (context.flags.name !== undefined && context.flags.name.trim() === '') {
    context.output.error('Flag --name must not be empty.')
    return 1
  }
  const name = context.flags.name?.trim() || 'cli'
  const expiresDays = context.flags['expires-days']
  if (expiresDays !== undefined && (!Number.isFinite(expiresDays) || expiresDays <= 0)) {
    context.output.error('Flag --expires-days must be a positive number.')
    return 1
  }
  const guard = selectTokenGuard(guards, defaultGuard, context.flags.guard, context.output)
  if (guard === undefined) return 1

  await context.app?.()
  const abilities = (context.flags.abilities ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  const expiresAt = expiresDays === undefined ? undefined : now() + Math.round(expiresDays * MS_PER_DAY)
  const created = await guard.createToken(
    { id: userId },
    { name, abilities, ...(expiresAt === undefined ? {} : { expiresAt }) },
  )

  context.output.success(`Created token ${created.token.id}`)
  context.output.line(created.plainText)
  context.output.result({
    id: created.token.id,
    name: created.token.name,
    abilities: created.token.abilities,
    expiresAt: created.token.expiresAt,
    plainText: created.plainText,
  })
  return 0
}

/**
 * `fct auth:token:revoke <id>`: revokes one API token by id through the configured token guard.
 */
export async function runAuthTokenRevoke(
  context: AuthTokenRevokeContext,
  guards: Readonly<Record<string, TokenGuard>>,
  defaultGuard: string,
): Promise<number> {
  const raw = context.args.id
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (id === '') {
    context.output.error('Missing required argument: <id>.')
    return 1
  }
  const guard = selectTokenGuard(guards, defaultGuard, context.flags.guard, context.output)
  if (guard === undefined) return 1

  await context.app?.()
  const revoked = await guard.revokeToken(id)
  if (!revoked) {
    context.output.error(`Token "${id}" was not found.`)
    context.output.result({ id, revoked: false })
    return 1
  }
  context.output.success(`Revoked token ${id}`)
  context.output.result({ id, revoked: true })
  return 0
}

/**
 * `fct auth:token:prune`: deletes expired API tokens through the configured token guard.
 */
export async function runAuthTokenPrune(
  context: AuthTokenPruneContext,
  guards: Readonly<Record<string, TokenGuard>>,
  defaultGuard: string,
): Promise<number> {
  const guard = selectTokenGuard(guards, defaultGuard, context.flags.guard, context.output)
  if (guard === undefined) return 1

  await context.app?.()
  const pruned = await guard.pruneExpired()
  context.output.success(`Pruned ${pruned} expired ${pruned === 1 ? 'token' : 'tokens'}`)
  context.output.result({ pruned })
  return 0
}
