/**
 * Public contracts of `@factoria-js/auth`: session, token and OIDC guards, and policies.
 *
 * A *guard* answers "who is making this request?" (a session cookie, an API token, an OIDC sign-in).
 * A *policy* answers "may this user do this to that thing?". Guards run in the `auth` middleware;
 * policies run where you call `authorize()` or wrap a handler with `guarded()`.
 */
import type { HookEmitter, HttpContext } from '@factoria-js/core'
import type { Database } from '@factoria-js/database'

declare module '@factoria-js/core' {
  interface HttpContext {
    /** Who made the request. Needs the `auth` middleware; without it, reading this throws FCT_E093 (fail closed). */
    readonly auth: AuthContext
  }
}

/** The smallest user the framework needs. Your user model has more fields; policies see all of them. */
export interface AuthUser {
  readonly id: string | number
}

/** A database connection, or a function that returns one (the plugin supplies `container.make('db')`). */
export type DatabaseSource = Database | (() => Database)

/** Claims of a validated OIDC ID token. */
export interface IdTokenClaims {
  readonly iss: string
  readonly sub: string
  readonly aud: string | readonly string[]
  readonly exp: number
  readonly iat?: number
  readonly nonce?: string
  readonly email?: string
  readonly email_verified?: boolean
  readonly name?: string
  readonly [claim: string]: unknown
}

/** Where users come from. */
export interface UserProvider<U extends AuthUser = AuthUser> {
  /** `undefined` (or `null`) when the user no longer exists: the request is then unauthenticated. */
  findById(id: string | number): Promise<U | undefined | null>
  /** For password sign-in forms. Not used by the built-in guards. */
  findByCredentials?(input: Readonly<Record<string, unknown>>): Promise<U | undefined | null>
  /** OIDC: map validated claims to a user, creating one on first sign-in. Return `undefined` or `null` to refuse sign-in (FCT_E095). */
  findOrCreateFromClaims?(claims: IdTokenClaims): Promise<U | undefined | null>
  /**
   * `fct auth:user` creates users through this. `passwordHash` is an Argon2id PHC string, never the plain password.
   * Needed only when the app creates users from the CLI.
   */
  create?(input: { readonly email: string; readonly name?: string; readonly passwordHash: string }): Promise<U>
}

/** Metadata of the API token that authenticated a request. The secret is never available again. */
export interface ApiTokenInfo {
  readonly id: string
  readonly name: string
  readonly abilities: readonly string[]
  readonly expiresAt: number | undefined
}

/** `ctx.auth`: the authenticated caller of this request. */
export interface AuthContext {
  /** The user the request acts as: the impersonated user while impersonating. */
  readonly user: AuthUser
  /** The guard name from the plugin config, e.g. `web` or `api`. */
  readonly guard: string
  /** Present when the request was authenticated by an API token. */
  readonly token?: ApiTokenInfo
  /** The real signed-in user while `user` is being impersonated; `undefined` otherwise. */
  readonly impersonator?: AuthUser
  /** True when the token (or, for session users, the `abilities` function of the guard) grants `ability`. `*` grants all. */
  can(ability: string): boolean
  /** True only when `ability` itself was granted. Unlike `can()`, a `*` grant does not satisfy it. */
  has(ability: string): boolean
}

/** What a guard returns for an authenticated request. */
export interface GuardResult {
  readonly user: AuthUser
  readonly abilities: readonly string[]
  readonly token?: ApiTokenInfo
  /** The real user while `user` is impersonated (session guard only). */
  readonly impersonator?: AuthUser
}

/** Hook payload of `auth:impersonation-started` and `auth:impersonation-stopped`. Ids only, never user records. */
export interface ImpersonationEvent {
  /** The real user who impersonates. */
  readonly actorId: string | number
  /** The impersonated user. */
  readonly targetId: string | number
  /** The guard name, e.g. `web`. */
  readonly guard: string
  /**
   * Why it stopped: `stopped` (stopImpersonating), `credentials-changed` (the actor's password, remember token or
   * credentialVersion changed: the session is signed out), `ability-revoked`, `actor-missing` or `target-missing`.
   */
  readonly reason?: 'stopped' | 'credentials-changed' | 'ability-revoked' | 'actor-missing' | 'target-missing'
  /** Epoch milliseconds. */
  readonly at: number
}

declare module '@factoria-js/core' {
  interface Hooks {
    /** A user started impersonating another (`impersonate()`). `currentActor()` is the real actor. */
    'auth:impersonation-started': [event: ImpersonationEvent]
    /** An impersonation ended, explicitly or because the actor's credentials or ability changed. */
    'auth:impersonation-stopped': [event: ImpersonationEvent]
  }
}

export interface GuardDependencies {
  /** The app's `'db'` binding. */
  readonly database: () => Database
  /** The app's hooks, for the impersonation events. */
  readonly hooks?: HookEmitter
}

/** Something that can identify the caller. */
export interface Guard {
  readonly kind: 'session' | 'token' | 'oidc' | (string & {})
  /** `undefined` means "not authenticated": the middleware then answers FCT_E093. */
  authenticate(ctx: HttpContext): Promise<GuardResult | undefined>
  /** Called by the plugin at boot so a guard can use the app's database without being given one. */
  attach?(dependencies: GuardDependencies): void
}

// ── session guard ────────────────────────────────────────────────────────────

export interface SessionGuardOptions<U extends AuthUser = AuthUser> {
  readonly provider: UserProvider<U>
  /** Session key for the user id. Default `auth.user_id`. */
  readonly sessionKey?: string
  /** Abilities of a signed-in user, for `ctx.auth.can()` and `requireAbility()`. Default: none (fail closed). */
  readonly abilities?: (user: U, ctx: HttpContext) => readonly string[] | Promise<readonly string[]>
  /** "Sign in as" rules. Impersonation always needs the `impersonate` ability (see `abilities`). */
  readonly impersonation?: ImpersonationOptions<U>
}

export interface ImpersonationOptions<U extends AuthUser = AuthUser> {
  /**
   * May `target` be impersonated by `actor`? Default (fails closed): only when the actor already holds every ability
   * the target has (`*` only by an actor with `*`), and never a target that itself has the `impersonate` ability,
   * so impersonation never grants an ability the actor lacks. The actor themself is always refused, whatever this returns.
   */
  readonly canBeImpersonated?: (target: U, actor: U) => boolean | Promise<boolean>
  /**
   * What identifies the actor's current credentials. When it changes (password reset, revoked remember-me, a bumped
   * counter) the impersonation ends and the session is signed out. Default: the user's `password`, `password_hash`,
   * `passwordHash`, `remember_token` and `rememberToken` fields. Only a hash of it is stored in the session.
   * When it returns nothing (and the user has none of those fields), `impersonate()` is refused with FCT_E130.
   */
  readonly credentialVersion?: (actor: U) => string | number | null | undefined
}

export interface SessionGuard<U extends AuthUser = AuthUser> extends Guard {
  readonly kind: 'session'
  /** Stores the user id in the session and regenerates the session id (stops session fixation). */
  login(ctx: HttpContext, user: U): Promise<void>
  /** Invalidates the session. */
  logout(ctx: HttpContext): Promise<void>
  /**
   * Starts acting as `targetId` for the rest of this session. The actor (the signed-in user) needs the
   * `impersonate` ability and the target must pass `canBeImpersonated`; otherwise FCT_E130 (403).
   * Needs an authenticated request (`auth` middleware on this guard). Returns the target.
   * The three impersonation members are optional so a guard written without them still type-checks;
   * `sessionGuard()` returns an {@link ImpersonatingSessionGuard}, which always has them.
   */
  impersonate?(ctx: HttpContext, targetId: string | number): Promise<U>
  /** Ends the impersonation and acts as the real user again. Returns false when there was none. */
  stopImpersonating?(ctx: HttpContext): Promise<boolean>
  /** The real user while impersonating, else `undefined`. */
  impersonator?(ctx: HttpContext): AuthUser | undefined
}

/** What `sessionGuard()` returns: a session guard that always supports impersonation. */
export interface ImpersonatingSessionGuard<U extends AuthUser = AuthUser> extends SessionGuard<U> {
  impersonate(ctx: HttpContext, targetId: string | number): Promise<U>
  stopImpersonating(ctx: HttpContext): Promise<boolean>
  impersonator(ctx: HttpContext): AuthUser | undefined
}

// ── token guard ──────────────────────────────────────────────────────────────

export interface TokenGuardOptions<U extends AuthUser = AuthUser> {
  /**
   * Loads the token's owner. Default: `{ id }` with the owner id as stored, for API clients that have no user table.
   * Without a provider the owner is not checked against any table, so an orphaned token still authenticates.
   */
  readonly provider?: UserProvider<U>
  /** Default: the app's `'db'` binding. */
  readonly database?: DatabaseSource
  /** Default `factoria_api_tokens`. */
  readonly table?: string
  /** Clock in epoch milliseconds, for tests. */
  readonly now?: () => number
}

export interface CreateTokenOptions {
  /** A label for the token list, e.g. `ci-deploy`. */
  readonly name: string
  /** What the token may do, e.g. `['server:update']`. Use `['*']` for everything. */
  readonly abilities: readonly string[]
  /** Epoch milliseconds, or a Date. Default: never expires. */
  readonly expiresAt?: number | Date
}

/** Options of `TokenGuard.pruneExpired()`. */
export interface PruneExpiredOptions {
  /** Epoch milliseconds, or a Date: tokens expired at or before it are deleted. Default: now. */
  readonly before?: number | Date
  /** Only this user's tokens are considered. Default: every user's tokens. */
  readonly user?: { readonly id: string | number }
}

export interface CreatedToken {
  /** `fct_<id>.<secret>`. Shown once: only a SHA-256 of the secret is stored. */
  readonly plainText: string
  readonly token: ApiTokenInfo
}

/** Stored API token metadata returned by `listTokens()` and `findToken()`. Never includes token hashes or plain tokens. */
export interface ApiTokenRecord extends ApiTokenInfo {
  readonly userId: string
  readonly lastUsedAt: number | undefined
  readonly createdAt: number
}

export interface TokenGuard<U extends AuthUser = AuthUser> extends Guard {
  readonly kind: 'token'
  createToken(user: U, options: CreateTokenOptions): Promise<CreatedToken>
  /** Deletes one token by id. Returns whether it existed. */
  revokeToken(id: string): Promise<boolean>
  /** Deletes one token by id only when it belongs to `owner`. Returns false when missing or owned by someone else. */
  revokeOwnedToken(id: string, owner: AuthUser): Promise<boolean>
  /** Deletes every token of a user. Returns how many. */
  revokeAllTokens(user: AuthUser): Promise<number>
  /** Lists metadata for every token owned by `user`. Never returns token hashes or plain tokens. */
  listTokens(user: AuthUser): Promise<readonly ApiTokenRecord[]>
  /** Looks up one token's metadata by id, or `undefined` when missing. Never returns token hashes or plain tokens. */
  findToken(id: string): Promise<ApiTokenRecord | undefined>
  /** Deletes tokens expired at or before `before` (default: now), or only one user's expired tokens with `{ user }`. Returns how many were deleted. */
  pruneExpired(before?: number | Date | PruneExpiredOptions): Promise<number>
}

// ── shared secret guard ──────────────────────────────────────────────────────

/** Options of {@link sharedSecretGuard}. */
export interface SharedSecretGuardOptions<U extends AuthUser = AuthUser> {
  /** HTTP header name carrying the shared secret, e.g. `x-internal-secret`. */
  readonly header: string
  /** Shared secret (at least 32 characters). Compared in constant time via SHA-256 digests. */
  readonly secret: string
  /** The user attached to `ctx.auth.user` when the request header matches `secret`. */
  readonly user: U
  /** Abilities granted to `ctx.auth`. Default: none (fail closed). */
  readonly abilities?: readonly string[]
}

// ── OIDC guard ───────────────────────────────────────────────────────────────

export interface OidcGuardOptions<U extends AuthUser = AuthUser> {
  /** The issuer URL; `/.well-known/openid-configuration` is appended. Must match the `issuer` in the discovery document exactly. */
  readonly issuer: string
  readonly clientId: string
  readonly clientSecret?: string
  readonly redirectUri: string
  /** Default `['openid', 'profile', 'email']`. */
  readonly scopes?: readonly string[]
  /** Needs `findOrCreateFromClaims`. */
  readonly provider: UserProvider<U> & Required<Pick<UserProvider<U>, 'findOrCreateFromClaims'>>
  /** Signs the user in after the callback. Default: a session guard over the same provider. */
  readonly sessionGuard?: SessionGuard<U>
  /** For tests or a proxy. Default `globalThis.fetch`. */
  readonly fetch?: typeof fetch
  /** Clock in epoch milliseconds, for tests. */
  readonly now?: () => number
  /** Allowed clock difference in seconds for `exp`, `nbf` and `iat`. Default 60. */
  readonly clockSkewSeconds?: number
  /** Timeout for each call to the identity provider. Default 10 000 ms. */
  readonly timeoutMs?: number
}

export interface OidcCallbackResult<U extends AuthUser = AuthUser> {
  readonly user: U
  readonly claims: IdTokenClaims
}

/** What `handleCallbackResult()` resolves: a signed-in user, or a refusal that signed nobody in. */
export type OidcCallbackOutcome<U extends AuthUser = AuthUser> =
  | ({ readonly refused?: false } & OidcCallbackResult<U>)
  | { readonly refused: true; readonly reason: string }

export interface OidcGuard<U extends AuthUser = AuthUser> extends Guard {
  readonly kind: 'oidc'
  /** 302 to the provider's authorization endpoint, after storing `state`, `nonce` and the PKCE verifier in the session. */
  redirectToProvider(ctx: HttpContext): Promise<Response>
  /** Validates the callback and signs the user in (new session id). Any failure is FCT_E095. */
  handleCallback(ctx: HttpContext): Promise<OidcCallbackResult<U>>
  /**
   * Like `handleCallback()`, but a refusal (FCT_E095 during the callback) resolves `{ refused: true, reason }` and
   * signs nobody in. Other errors (a provider outage in the user lookup, a bug) still throw.
   * `reason` is internal (the same text as the log's `meta.reason`): never show it verbatim to a user.
   */
  handleCallbackResult(ctx: HttpContext): Promise<OidcCallbackOutcome<U>>
  logout(ctx: HttpContext): Promise<void>
}

// ── plugin and policies ──────────────────────────────────────────────────────

export interface AuthGuardsBinding {
  /** The guard selected by `auth({ default })`. */
  readonly default: string
  /** A frozen copy of the named guards passed to `auth({ guards })`. */
  readonly guards: Readonly<Record<string, Guard>>
}

export interface AuthOptions {
  /** Named guards. Each is available as the middleware `auth:<name>`. */
  readonly guards: Readonly<Record<string, Guard>>
  /** The guard behind the plain `auth` middleware. Must be a key of `guards`. */
  readonly default: string
  /** The provider that `fct auth:user` creates users through; usually the same one the guards use. Bound as `auth.users`. */
  readonly users?: UserProvider
  /** Named token guard in `guards` used by `fct auth:token:*` commands when multiple token guards exist. */
  readonly tokenGuard?: string
}

declare module '@factoria-js/core' {
  interface ContainerBindings {
    /** Immutable default and named guard snapshot from `auth()`; absent when the auth plugin is not installed. */
    'auth.guards': AuthGuardsBinding
    /** The `users` option of `auth()`, for the `fct auth:user` command. Absent when the option is not set. */
    'auth.users': UserProvider
  }
}

/** One rule of a policy. Returns exactly `true` to allow; anything else denies. */
export type PolicyRule<U = any, R = any> = (user: U, resource: R) => boolean | Promise<boolean>

/** A set of rules by action name, made with `definePolicy()`. */
export type Policy = Readonly<Record<string, PolicyRule>>
