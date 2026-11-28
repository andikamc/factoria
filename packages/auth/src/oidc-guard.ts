import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { sessionOf } from '@factoria-js/session'
import type { AuthUser, IdTokenClaims, OidcCallbackOutcome, OidcCallbackResult, OidcGuard, OidcGuardOptions } from './contracts.ts'
import { signInFailed } from './errors.ts'
import { sessionGuard } from './session-guard.ts'

const PENDING_KEY = 'auth.oidc.pending'
const DISCOVERY_TTL_MS = 60 * 60 * 1000
const JWKS_REFRESH_MIN_MS = 30_000
const DEFAULT_TIMEOUT_MS = 10_000
/** A started sign-in expires after this long: a callback hours later is not the user who clicked. */
const PENDING_TTL_MS = 10 * 60 * 1000
const BASE64URL = /^[A-Za-z0-9_-]+$/

interface Discovery {
  readonly issuer: string
  readonly authorization_endpoint: string
  readonly token_endpoint: string
  readonly jwks_uri: string
}

interface Pending {
  readonly state: string
  readonly nonce: string
  readonly verifier: string
  readonly startedAt: number
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Equal strings, compared in constant time. */
function sameSecret(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest()
  const right = createHash('sha256').update(b).digest()
  return timingSafeEqual(left, right)
}

/** Endpoints must use https; plain http is accepted only for loopback (local test providers). */
function assertSecureUrl(value: unknown, what: string): string {
  if (typeof value !== 'string') throw signInFailed(`${what} is missing from the discovery document`)
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw signInFailed(`${what} is not a URL`)
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw signInFailed(`${what} must use https`)
  return value
}

function decodeSegment(segment: string | undefined, what: string): Json {
  if (segment === undefined || !BASE64URL.test(segment)) throw signInFailed(`ID token ${what} is not base64url`)
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    if (!isObject(parsed)) throw new Error('not an object')
    return parsed
  } catch (error) {
    throw signInFailed(`ID token ${what} is not a JSON object`, error)
  }
}

/**
 * Sign-in with an OpenID Connect provider through the authorization code flow with PKCE (S256).
 *
 * `redirectToProvider()` sends the browser to the provider with a fresh `state`, `nonce` and PKCE
 * challenge, all remembered in the session. `handleCallback()` checks `state`, exchanges the code
 * (sending the PKCE verifier), validates the ID token — signature (RS256 or ES256 from the provider's
 * JWKS), `iss`, `aud`, `exp`, `iat`, `nonce` — maps the claims to a user and signs the user in with a new
 * session id. Anything wrong is FCT_E095, with the precise reason in the error's `meta.reason` for logs.
 *
 * Needs the `session` middleware on both routes. Works with any compliant provider (Google Workspace,
 * Entra ID, Keycloak): only the issuer URL differs.
 */
export function oidcGuard<U extends AuthUser = AuthUser>(options: OidcGuardOptions<U>): OidcGuard<U> {
  const issuer = options.issuer
  const scopes = options.scopes ?? ['openid', 'profile', 'email']
  const call = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const skewSeconds = options.clockSkewSeconds ?? 60
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const signedIn = options.sessionGuard ?? sessionGuard<U>({ provider: options.provider })

  let discovery: { readonly value: Discovery; readonly fetchedAt: number } | undefined
  let jwks: { readonly keys: readonly Json[]; readonly fetchedAt: number } | undefined
  const keyCache = new Map<string, KeyObject>()

  async function getJson(url: string, init: RequestInit, what: string): Promise<Json> {
    let response: Response
    try {
      response = await call(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      throw signInFailed(`${what} request failed`, error)
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw signInFailed(`${what} answered HTTP ${response.status}`)
    }
    try {
      const body: unknown = await response.json()
      if (!isObject(body)) throw new Error('not an object')
      return body
    } catch (error) {
      throw signInFailed(`${what} did not answer JSON`, error)
    }
  }

  async function getDiscovery(): Promise<Discovery> {
    if (discovery !== undefined && now() - discovery.fetchedAt < DISCOVERY_TTL_MS) return discovery.value
    const document = await getJson(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, { headers: { accept: 'application/json' } }, 'discovery')
    // OIDC Discovery 4.3: the issuer in the document must be exactly the issuer we were configured with.
    if (document.issuer !== issuer) throw signInFailed('discovery issuer does not match the configured issuer')
    const value: Discovery = {
      issuer,
      authorization_endpoint: assertSecureUrl(document.authorization_endpoint, 'authorization_endpoint'),
      token_endpoint: assertSecureUrl(document.token_endpoint, 'token_endpoint'),
      jwks_uri: assertSecureUrl(document.jwks_uri, 'jwks_uri'),
    }
    discovery = { value, fetchedAt: now() }
    return value
  }

  async function loadJwks(uri: string): Promise<readonly Json[]> {
    const body = await getJson(uri, { headers: { accept: 'application/json' } }, 'JWKS')
    if (!Array.isArray(body.keys)) throw signInFailed('JWKS has no keys array')
    const keys = body.keys.filter(isObject)
    jwks = { keys, fetchedAt: now() }
    keyCache.clear()
    return keys
  }

  /** The signing key for `kid`; refetches the JWKS once when the key is unknown (key rotation), at most every 30 s. */
  async function signingKey(uri: string, kid: string | undefined, alg: 'RS256' | 'ES256'): Promise<KeyObject> {
    const find = (keys: readonly Json[]): Json | undefined => {
      const usable = keys.filter((key) => (key.use === undefined || key.use === 'sig') && key.kty === (alg === 'RS256' ? 'RSA' : 'EC'))
      return kid === undefined ? (usable.length === 1 ? usable[0] : undefined) : usable.find((key) => key.kid === kid)
    }
    let jwk = find(jwks?.keys ?? [])
    if (jwk === undefined && (jwks === undefined || now() - jwks.fetchedAt >= JWKS_REFRESH_MIN_MS)) jwk = find(await loadJwks(uri))
    if (jwk === undefined) throw signInFailed('no matching signing key in the JWKS')
    if (alg === 'ES256' && jwk.crv !== 'P-256') throw signInFailed('ES256 needs a P-256 key')
    const cacheKey = `${alg}:${typeof jwk.kid === 'string' ? jwk.kid : ''}`
    let key = keyCache.get(cacheKey)
    if (key === undefined) {
      try {
        key = createPublicKey({ key: jwk, format: 'jwk' } as Parameters<typeof createPublicKey>[0])
      } catch (error) {
        throw signInFailed('the signing key could not be imported', error)
      }
      keyCache.set(cacheKey, key)
    }
    return key
  }

  async function validateIdToken(token: string, expected: Pending, found: Discovery): Promise<IdTokenClaims> {
    const parts = token.split('.')
    if (parts.length !== 3) throw signInFailed('ID token is not a three-part JWS')
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string]
    const header = decodeSegment(encodedHeader, 'header')
    // An allow-list, not a deny-list: `none` and HMAC algorithms (which would let the public key act as the secret) never match.
    if (header.alg !== 'RS256' && header.alg !== 'ES256') throw signInFailed(`ID token algorithm ${String(header.alg)} is not accepted`)
    const alg = header.alg
    if (!BASE64URL.test(encodedSignature)) throw signInFailed('ID token signature is not base64url')
    const key = await signingKey(found.jwks_uri, typeof header.kid === 'string' ? header.kid : undefined, alg)
    const data = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii')
    const signature = Buffer.from(encodedSignature, 'base64url')
    let valid: boolean
    try {
      valid = verify('sha256', data, alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, signature)
    } catch (error) {
      throw signInFailed('ID token signature could not be checked', error)
    }
    if (!valid) throw signInFailed('ID token signature is invalid')

    const claims = decodeSegment(encodedPayload, 'payload')
    const seconds = Math.floor(now() / 1000)
    if (claims.iss !== found.issuer) throw signInFailed('ID token issuer does not match')
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!audience.includes(options.clientId)) throw signInFailed('ID token audience does not include this client')
    if (audience.length > 1 && claims.azp !== options.clientId) throw signInFailed('ID token has several audiences and azp is not this client')
    if (typeof claims.exp !== 'number' || claims.exp + skewSeconds <= seconds) throw signInFailed('ID token has expired')
    if (typeof claims.iat !== 'number' || claims.iat - skewSeconds > seconds) throw signInFailed('ID token was issued in the future')
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf - skewSeconds > seconds)) throw signInFailed('ID token is not valid yet')
    if (typeof claims.sub !== 'string' || claims.sub === '') throw signInFailed('ID token has no subject')
    if (typeof claims.nonce !== 'string' || !sameSecret(claims.nonce, expected.nonce)) throw signInFailed('ID token nonce does not match')
    return claims as IdTokenClaims
  }

  /** Checks the callback and the ID token. Throws FCT_E095 on any refusal; never signs anyone in. */
  async function verifyCallback(ctx: HttpContext): Promise<IdTokenClaims> {
    const session = sessionOf(ctx)
    const stored = session.get<Pending>(PENDING_KEY)
    // One try per started sign-in: the pending data is gone whatever happens next.
    session.forget(PENDING_KEY)
    const query = ctx.url.searchParams
    if (stored === undefined || typeof stored.state !== 'string') throw signInFailed('no sign-in was started in this session')
    if (now() - stored.startedAt > PENDING_TTL_MS) throw signInFailed('the sign-in took too long')
    const providerError = query.get('error')
    if (providerError !== null) throw signInFailed(`the provider refused: ${providerError.slice(0, 80)}`)
    const state = query.get('state')
    if (state === null || !sameSecret(state, stored.state)) throw signInFailed('state does not match')
    const code = query.get('code')
    if (code === null || code === '') throw signInFailed('the callback has no code')

    const found = await getDiscovery()
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: stored.verifier,
    })
    if (options.clientSecret !== undefined) form.set('client_secret', options.clientSecret)
    const tokens = await getJson(
      found.token_endpoint,
      { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form },
      'token endpoint',
    )
    if (typeof tokens.id_token !== 'string') throw signInFailed('the token response has no id_token')
    return validateIdToken(tokens.id_token, stored, found)
  }

  const guard: OidcGuard<U> = {
    kind: 'oidc',
    authenticate: (ctx) => signedIn.authenticate(ctx),
    async redirectToProvider(ctx: HttpContext) {
      const found = await getDiscovery()
      const pending: Pending = {
        state: randomBytes(32).toString('base64url'),
        nonce: randomBytes(32).toString('base64url'),
        // 32 random bytes → 43 characters, inside RFC 7636's 43–128.
        verifier: randomBytes(32).toString('base64url'),
        startedAt: now(),
      }
      sessionOf(ctx).put(PENDING_KEY, pending)
      const url = new URL(found.authorization_endpoint)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', options.clientId)
      url.searchParams.set('redirect_uri', options.redirectUri)
      url.searchParams.set('scope', scopes.join(' '))
      url.searchParams.set('state', pending.state)
      url.searchParams.set('nonce', pending.nonce)
      url.searchParams.set('code_challenge', createHash('sha256').update(pending.verifier).digest('base64url'))
      url.searchParams.set('code_challenge_method', 'S256')
      return new Response(null, { status: 302, headers: { location: url.toString(), 'cache-control': 'no-store' } })
    },
    async handleCallback(ctx: HttpContext): Promise<OidcCallbackResult<U>> {
      const claims = await verifyCallback(ctx)
      const user = await options.provider.findOrCreateFromClaims(claims)
      if (user === undefined || user === null) throw signInFailed('the user provider refused the claims')
      await signedIn.login(ctx, user)
      return { user, claims }
    },
    async handleCallbackResult(ctx: HttpContext): Promise<OidcCallbackOutcome<U>> {
      let claims: IdTokenClaims
      try {
        claims = await verifyCallback(ctx)
      } catch (error) {
        // Only a refused check becomes a result; the user lookup and login below always throw.
        if (error instanceof FactoriaError && error.code === 'FCT_E095') return { refused: true, reason: String(error.meta.reason) }
        throw error
      }
      const user = await options.provider.findOrCreateFromClaims(claims)
      if (user === undefined || user === null) return { refused: true, reason: 'the user provider refused the claims' }
      await signedIn.login(ctx, user)
      return { refused: false, user, claims }
    },
    logout: (ctx) => signedIn.logout(ctx),
  }
  return guard
}
