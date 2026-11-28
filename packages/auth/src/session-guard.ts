import { createHash, timingSafeEqual } from 'node:crypto'
import { FactoriaError, currentContext, setActor } from '@factoria-js/core'
import type { HookEmitter, HttpContext } from '@factoria-js/core'
import { sessionOf } from '@factoria-js/session'
import type { AuthUser, GuardDependencies, ImpersonatingSessionGuard, ImpersonationEvent, SessionGuardOptions } from './contracts.ts'
import { AUTH_KEY, authOf } from './errors.ts'

const DEFAULT_KEY = 'auth.user_id'
/** The ability an actor needs to impersonate (checked through the guard's `abilities`). */
export const IMPERSONATE_ABILITY = 'impersonate'
/** Session key of the impersonation record; the plain user key keeps the real user, so stopping needs no lookup. */
const IMPERSONATION_SUFFIX = '.impersonating'
/** Marks this request as impersonated, for other packages (the device-session limit skips it). */
export const IMPERSONATING_STATE = 'factoria.auth.impersonating'

/** Stored in the session while impersonating. `fp` is a hash of the actor's credential version, never the value. */
interface ImpersonationRecord {
  readonly target: string | number
  readonly fp: string
  readonly at: number
}

const CREDENTIAL_FIELDS = ['password', 'password_hash', 'passwordHash', 'remember_token', 'rememberToken'] as const

/**
 * The default credential version: the known credential fields of the user, or `undefined` when it has none.
 * Without a version a password reset could not be noticed, so impersonation is refused for such a user.
 */
function defaultCredentialVersion(user: AuthUser): string | undefined {
  const record = user as unknown as Readonly<Record<string, unknown>>
  if (!CREDENTIAL_FIELDS.some((field) => record[field] !== undefined && record[field] !== null)) return undefined
  return CREDENTIAL_FIELDS.map((field) => (record[field] === undefined || record[field] === null ? '' : String(record[field]))).join('\u0000')
}

/**
 * The default protection: a target may be impersonated only when the actor already holds every ability the target
 * has (`*` only by an actor with `*`), and never a target who can impersonate. So impersonation never grants an
 * ability the actor did not have.
 */
function holdsEvery(actor: readonly string[], target: readonly string[]): boolean {
  if (actor.includes('*')) return true
  return target.every((ability) => ability !== '*' && actor.includes(ability))
}

/** SHA-256 of the credential version bound to the actor id: the session never holds a password hash or token. */
function fingerprint(actorId: string | number, version: string | number | null | undefined): string {
  return createHash('sha256').update(`factoria.impersonation\u0000${String(actorId)}\u0000${version ?? ''}`).digest('base64url')
}

function sameFingerprint(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function refused(message: string, meta: Readonly<Record<string, unknown>>): FactoriaError {
  return new FactoriaError('FCT_E130', message, { expose: true, meta })
}

function isImpersonationRecord(value: unknown): value is ImpersonationRecord {
  if (typeof value !== 'object' || value === null) return false
  const { target, fp } = value as Record<string, unknown>
  return (typeof target === 'string' || typeof target === 'number') && typeof fp === 'string'
}

/** The guard name of this request's `ctx.auth`, for event payloads. */
function guardName(ctx: HttpContext): string {
  return (ctx.state[AUTH_KEY] as { guard?: string } | undefined)?.guard ?? 'session'
}

/** Sets `currentActor()` to the real user, when a request context is active (always inside an HTTP request). */
function actAs(user: AuthUser): void {
  if (currentContext() !== undefined) setActor({ id: user.id, type: 'user' })
}

/**
 * Guard for browser users: the signed-in user's id lives in the server-side session.
 * Needs the `session` middleware before `auth`.
 *
 * `login()` regenerates the session id, so an id an attacker planted before sign-in is worthless
 * afterwards (session fixation). A session whose user was deleted counts as signed out.
 *
 * Impersonation ("sign in as"): the real user's id stays under the session key, and the target and a fingerprint of
 * the actor's credentials go under `<key>.impersonating`. Every request re-checks the actor: a changed credential
 * signs the session out, a lost `impersonate` ability or a deleted target ends the impersonation.
 */
export function sessionGuard<U extends AuthUser = AuthUser>(options: SessionGuardOptions<U>): ImpersonatingSessionGuard<U> {
  const key = options.sessionKey ?? DEFAULT_KEY
  const impersonationKey = `${key}${IMPERSONATION_SUFFIX}`
  const abilitiesOf = async (user: U, ctx: HttpContext): Promise<readonly string[]> => (await options.abilities?.(user, ctx)) ?? []
  const can = async (user: U, ability: string, ctx: HttpContext): Promise<boolean> => {
    const granted = await abilitiesOf(user, ctx)
    return granted.includes('*') || granted.includes(ability)
  }
  const credentialVersion = options.impersonation?.credentialVersion ?? ((user: U) => defaultCredentialVersion(user))
  const defaultCanBeImpersonated = async (target: U, actor: U, ctx: HttpContext): Promise<boolean> => {
    const [targetAbilities, actorAbilities] = await Promise.all([abilitiesOf(target, ctx), abilitiesOf(actor, ctx)])
    const targetCanImpersonate = targetAbilities.includes('*') || targetAbilities.includes(IMPERSONATE_ABILITY)
    return !targetCanImpersonate && holdsEvery(actorAbilities, targetAbilities)
  }
  let hooks: HookEmitter | undefined

  const emit = async (name: 'auth:impersonation-started' | 'auth:impersonation-stopped', event: ImpersonationEvent): Promise<void> => {
    await hooks?.emit(name, event)
  }

  const stopped = async (ctx: HttpContext, actorId: string | number, targetId: string | number, reason: NonNullable<ImpersonationEvent['reason']>): Promise<void> => {
    await emit('auth:impersonation-stopped', { actorId, targetId, guard: guardName(ctx), reason, at: Date.now() })
  }

  return {
    kind: 'session',
    attach(dependencies: GuardDependencies) {
      hooks = dependencies.hooks
    },
    async authenticate(ctx: HttpContext) {
      const session = sessionOf(ctx)
      const id = session.get<string | number>(key)
      if (id === undefined) return undefined
      const user = await options.provider.findById(id)
      if (user === undefined || user === null) {
        session.forget(key)
        session.forget(impersonationKey)
        return undefined
      }
      const record = session.get<unknown>(impersonationKey)
      if (record === undefined) return { user, abilities: await abilitiesOf(user, ctx) }
      if (!isImpersonationRecord(record)) {
        session.forget(impersonationKey)
        return { user, abilities: await abilitiesOf(user, ctx) }
      }
      // The actor's credentials changed since the impersonation began (password reset, remember-me revoked):
      // whoever holds this session may no longer be the actor, so the whole session is signed out.
      if (!sameFingerprint(record.fp, fingerprint(user.id, credentialVersion(user)))) {
        await session.invalidate()
        await stopped(ctx, user.id, record.target, 'credentials-changed')
        return undefined
      }
      const actorAbilities = await abilitiesOf(user, ctx)
      if (!actorAbilities.includes('*') && !actorAbilities.includes(IMPERSONATE_ABILITY)) {
        session.forget(impersonationKey)
        await stopped(ctx, user.id, record.target, 'ability-revoked')
        return { user, abilities: actorAbilities }
      }
      const target = await options.provider.findById(record.target)
      if (target === undefined || target === null) {
        session.forget(impersonationKey)
        await stopped(ctx, user.id, record.target, 'target-missing')
        return { user, abilities: actorAbilities }
      }
      ctx.state[IMPERSONATING_STATE] = true
      // The request acts as the target, with the target's abilities; the middleware sets currentActor() to `user`.
      return { user: target, abilities: await abilitiesOf(target, ctx), impersonator: user }
    },
    async login(ctx, user) {
      const session = sessionOf(ctx)
      session.forget(impersonationKey)
      // Claimed before the user id is stored: over the device limit (FCT_E131) the session stays signed out.
      await session.regenerate()
      // A custom session without device limits has no claimDevice: nothing to claim.
      await session.claimDevice?.(user.id)
      session.put(key, user.id)
    },
    async logout(ctx) {
      await sessionOf(ctx).invalidate()
    },
    async impersonate(ctx, targetId) {
      const auth = authOf(ctx)
      if (auth.token !== undefined) throw refused('Impersonation needs a browser session; API token requests cannot impersonate.', { reason: 'token' })
      const session = sessionOf(ctx)
      if (auth.impersonator !== undefined) throw refused('Stop the current impersonation before starting another.', { reason: 'nested' })
      const actorId = session.get<string | number>(key)
      if (actorId === undefined || String(actorId) !== String(auth.user.id)) {
        throw refused('Impersonation needs a session signed in with this guard.', { reason: 'not-session' })
      }
      const actor = auth.user as U
      if (!(await can(actor, IMPERSONATE_ABILITY, ctx))) throw refused(`Impersonation needs the "${IMPERSONATE_ABILITY}" ability.`, { reason: 'ability', actorId })
      if (String(targetId) === String(actor.id)) throw refused('You cannot impersonate yourself.', { reason: 'self', actorId })
      // Without a credential version a password reset of the actor would go unnoticed: refuse instead of trusting it.
      const version = credentialVersion(actor)
      if (version === undefined || version === null || version === '') {
        throw refused(
          'Impersonation needs a way to notice when your credentials change, and none was found: the user has no password, password_hash, passwordHash, remember_token or rememberToken field. Set impersonation.credentialVersion(user) on the session guard.',
          { reason: 'no-credential-version', actorId },
        )
      }
      const target = await options.provider.findById(targetId)
      // A missing target and a protected one look the same to the caller, so ids cannot be probed.
      if (target === undefined || target === null) {
        throw refused('This user cannot be impersonated.', { reason: 'protected', actorId, targetId })
      }
      const allowed =
        options.impersonation?.canBeImpersonated !== undefined
          ? (await options.impersonation.canBeImpersonated(target, actor)) === true
          : await defaultCanBeImpersonated(target, actor, ctx)
      if (!allowed) {
        throw refused('This user cannot be impersonated.', { reason: 'protected', actorId, targetId })
      }
      const record: ImpersonationRecord = { target: target.id, fp: fingerprint(actor.id, version), at: Date.now() }
      session.put(impersonationKey, record)
      // A new session id: the pre-impersonation id (maybe seen by the target's support chat, logs …) stops working.
      await session.regenerate()
      ctx.state[IMPERSONATING_STATE] = true
      actAs(actor)
      await emit('auth:impersonation-started', { actorId: actor.id, targetId: target.id, guard: auth.guard, at: record.at })
      return target
    },
    async stopImpersonating(ctx) {
      const session = sessionOf(ctx)
      const record = session.get<unknown>(impersonationKey)
      if (record === undefined) return false
      session.forget(impersonationKey)
      // Only this session changes: the target's own sessions and remember-me are never touched.
      await session.regenerate()
      delete ctx.state[IMPERSONATING_STATE]
      const actorId = session.get<string | number>(key)
      // currentActor() already is the real actor (set by the auth middleware while impersonating).
      if (actorId !== undefined && isImpersonationRecord(record)) await stopped(ctx, actorId, record.target, 'stopped')
      return true
    },
    impersonator(ctx) {
      return (ctx.state[AUTH_KEY] as { impersonator?: AuthUser } | undefined)?.impersonator
    },
  }
}
