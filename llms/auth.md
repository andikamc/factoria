# @factoria-js/auth

- **Version**: `1.1.0`
- **Directory**: `packages/auth`
- **Description**: Factoria auth: session and API-token guards, OIDC sign-in (authorization code + PKCE), policies

## README

# @factoria-js/auth

Authentication guards, OIDC sign-in and policies for Factoria. No runtime dependencies: tokens and ID tokens are handled with `node:crypto`.

A **guard** answers "who is calling?" in the `auth` middleware. A **policy** answers "may they do this to that?" where you call `authorize()` or wrap a handler with `guarded()`. Everything fails closed: no user is `FCT_E093` (401), a refusal is `FCT_E094` (403), a failed OIDC sign-in is `FCT_E095` (400).

## 1. Install

<!-- no-test -->
```ts
// factoria.config.ts
import { auth, ormUserProvider, sessionGuard, tokenGuard } from '@factoria-js/auth'
import { database } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { User } from './app/models/user.ts'
import dbConfig from './config/database.ts'

const provider = ormUserProvider(User) // User.find(id)

export default {
  plugins: [
    http(),
    database(dbConfig),
    session(),
    auth({ guards: { web: sessionGuard({ provider }), api: tokenGuard({ provider }) }, default: 'web' }),
  ],
}
```

The plugin registers `auth` (the default guard) and `auth:<name>` for each guard, and `ctx.auth = { user, guard, token?, can(ability) }`. Use `use: ['session', 'auth']` for the web guard and `use: ['auth:api']` for the API guard. Reading `ctx.auth` without the middleware is `FCT_E093`. After boot, the frozen `auth.guards` binding exposes `{ default, guards }` for framework integrations; it is absent unless `auth()` is installed. `auth.users` remains available only when the `users` option is set.

A `UserProvider` is `{ findById(id), findByCredentials?(input), findOrCreateFromClaims?(claims), create?(input) }`.

### Creating the first user

`fct auth:user` creates a user through the provider in `auth({ users })`. It is usually the same provider the guards use, and that provider needs a `create({ email, name?, passwordHash })` method. The option is optional; without it, or when the provider has no `create()`, the command stops with the message `auth({ users }) needs a provider with create()`. `ormUserProvider` does not have `create()` yet, so pass your own provider that implements it.

<!-- no-test -->
```ts
// factoria.config.ts
const provider: UserProvider<User> = {
  findById: (id) => User.find(id),
  create: ({ email, name, passwordHash }) => User.create({ email, name, passwordHash }),
}

export default {
  plugins: [auth({ guards: { web: sessionGuard({ provider }) }, default: 'web', users: provider })],
}
```

```sh
fct auth:user --email ann@example.test --name Ann --password-stdin < password.txt
fct auth:user --email ann@example.test
```

The password is never accepted as a flag. There are two ways to give it:

- `--password-stdin` reads all of stdin. One trailing newline (`\n` or `\r\n`) is removed.
- In a terminal, without the flag, the command asks for the password twice with echo off, and refuses when the two entries differ. Ctrl+C exits with 130 and leaves nothing changed.

Without either, the command refuses and creates nothing. A password under 8 characters is refused too. The password is hashed with the app's hasher and only the new user's id is printed; neither the password nor its hash is shown.

When a guard can only be built after other setup has run, wrap it in `lazyGuard(kind, factory)`. It takes the `kind` up front, so `auth()` can register it at boot, and it calls `factory` once on the first request. Concurrent first requests share that one call. If the factory throws or rejects, the next request tries again. A guard whose `kind` differs from the declared one fails with `FCT_E024` (500), a configuration error rather than a sign-in failure.

<!-- file: lazy-guard.ts -->
```ts
import { auth, lazyGuard, sessionGuard, tokenGuard } from '@factoria-js/auth'
import type { AuthUser, UserProvider } from '@factoria-js/auth'

declare const provider: UserProvider<AuthUser>

const api = lazyGuard('token', async () => tokenGuard({ provider }))
auth({ guards: { api, web: sessionGuard({ provider }) }, default: 'api' })
```

## 2. API tokens

`createToken(user, { name, abilities, expiresAt? })` returns `{ plainText, token }`. `plainText` is `fct_<id>.<secret>` and is shown **once**.

The table `factoria_api_tokens(id, user_id, name, token_hash, abilities, last_used_at, expires_at, created_at)` stores only a SHA-256 of the secret. SHA-256 is correct here and Argon2 would be wrong: a token is 256 random bits, so there is nothing to brute-force, and the hash is checked on every API request. The hash is compared with `timingSafeEqual`. Missing, malformed, unknown, tampered, expired, revoked and orphaned tokens all give the same `401`.

<!-- file: tokens.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auth, requireAbility, tokenGuard } from '@factoria-js/auth'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'

test('a token needs the ability the route requires', async () => {
  const users = new Map([[1, { id: 1 }]])
  const tokens = tokenGuard({ provider: { findById: (id) => Promise.resolve(users.get(Number(id))) } })
  const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })

  await using app = await createTestApp({
    plugins: [http(), database(config), auth({ guards: { api: tokens }, default: 'api' })],
    routes: (router) => {
      router.post('/servers/:id', { use: ['auth', requireAbility('server:update')] }, () => ({ updated: true }))
    },
  })

  const readOnly = await tokens.createToken({ id: 1 }, { name: 'read', abilities: ['server:read'] })
  const deployer = await tokens.createToken({ id: 1 }, { name: 'deploy', abilities: ['server:update'] })

  const refused = await app.http.post('/servers/1', { headers: { authorization: `Bearer ${readOnly.plainText}` } })
  refused.assertProblem(403, 'FCT_E094')
  const allowed = await app.http.post('/servers/1', { headers: { authorization: `Bearer ${deployer.plainText}` } })
  assert.equal(allowed.status, 200)
  const anonymous = await app.http.post('/servers/1')
  anonymous.assertProblem(401, 'FCT_E093')
})
```

`'*'` grants every ability. Manage stored tokens without touching `token_hash` or plain secrets:

- `listTokens(user)` returns `{ id, userId, name, abilities, lastUsedAt, expiresAt, createdAt }[]` for that user.
- `findToken(id)` returns that metadata for one token, or `undefined`.
- `revokeToken(id)` and `revokeAllTokens(user)` delete tokens; `revokeOwnedToken(id, owner)` deletes only when the token belongs to `owner` (returns `false` otherwise).
- `pruneExpired(before = now())` deletes tokens whose `expiresAt <= before` and returns the deleted count. Pass `{ before?, user? }` (`PruneExpiredOptions`) to limit it to one user's tokens: `pruneExpired({ user: { id } })`.

When at least one `tokenGuard` is configured on `auth({ guards })` (pass `tokenGuard: '<name>'` if more than one is configured), the plugin registers CLI commands to manage tokens:

```sh
fct auth:token:create --user 1 --name ci --abilities read,write --expires-days 30
fct auth:token:revoke <id>
fct auth:token:prune
```

`auth:token:create` prints the plain token **once**, on stdout only.

Token ids never start with `-` from this version on, so `fct auth:token:revoke <id>` always reads the id as an argument. A token id created by an older version may start with `-`; pass it after `--`: `fct auth:token:revoke -- <id>`.

For service-to-service headers or composite auth, use `sharedSecretGuard({ header, secret, user, abilities? })` and `anyOf(...guards)`. `sharedSecretGuard` compares SHA-256 digests in constant time, refuses secrets shorter than 32 characters (`FCT_E024`), and never logs the header. `anyOf` tries each guard in order and uses the first that authenticates (pass a name as the first argument to override the combined `kind`):

<!-- file: composite-guard.ts -->
```ts
import { anyOf, sharedSecretGuard, tokenGuard } from '@factoria-js/auth'

declare const secret: string

const api = anyOf(
  'api-or-worker',
  tokenGuard({}),
  sharedSecretGuard({ header: 'x-internal-secret', secret, user: { id: 'worker' }, abilities: ['jobs:run'] }),
)
```

A token guard without `provider` does not look the owner up in any table: the owner resolves to `{ id }` with the owner id as stored. This suits API clients that have no user table. The trade-off is that an orphaned token (its owner deleted) still authenticates, so pass a `provider` whenever users live in a table.

## 3. Browser sign-in

`sessionGuard({ provider, abilities? })` keeps the user id in the session. `abilities` can be `(user, ctx) => readonly string[] | Promise<readonly string[]>`, so permissions can be loaded asynchronously or scoped to the request. In a login handler call `guard.login(ctx, user)`: it calls `ctx.session.regenerate()` and stores the id, so a session id planted before login is useless afterwards. With `session({ deviceLimit })` it also claims a device slot (see the session README); over the limit it fails with `FCT_E131` and the session stays signed out. `guard.logout(ctx)` invalidates the session. A session whose user was deleted counts as signed out.

`passwordAuth({ session, … })` accepts a session guard whose user type differs from the provider's, as long as the guard's user is a supertype of the provider's user. Only the guard's `login()` is used, so no cast is needed.

### Impersonation ("sign in as")

Support staff can act as a user to see what they see. The session guard handles it:

- `guard.impersonate(ctx, targetId)` starts it. The signed-in user needs the `impersonate` ability (from the guard's `abilities`), else `FCT_E130` (403).
- The target must pass `impersonation.canBeImpersonated(target, actor)`. The default fails closed:
  - The actor must already hold every ability the target has. `*` counts only when the actor has `*`. So impersonation never grants an ability the actor lacked: a support user with `impersonate` and `tickets` cannot act as a billing admin.
  - A user who can impersonate cannot be impersonated (no admin-on-admin).
  - Nobody can impersonate themself.
  - A protected target and an unknown id give the same `FCT_E130`, so ids cannot be probed.
- The actor needs a detectable credential: one of the fields below, or `impersonation.credentialVersion(user)`. Otherwise `impersonate()` is refused with `FCT_E130`, because a password reset could not be noticed (for example, a user model that stores its hash as `passwordDigest`).
- While it runs, `ctx.auth.user` is the target, with the target's abilities. `ctx.auth.impersonator` (or `guard.impersonator(ctx)`) is the real user, and `currentActor()` is the real user too, so audit columns and logs show who really acted.
- `guard.stopImpersonating(ctx)` acts as the real user again. The target's own sessions and remember-me are never touched.
- `impersonate`, `stopImpersonating` and `impersonator` are optional on the `SessionGuard` interface, so a guard written without them still type-checks. `sessionGuard()` returns an `ImpersonatingSessionGuard`, which always has them.
- The session keeps the real user's id plus `{ target, fp }`, where `fp` is a SHA-256 fingerprint of the actor's credentials, never the credentials themselves. Every request recomputes it. When the actor's `password` / `remember_token` (or `impersonation.credentialVersion(user)`) changes, the session is signed out. A lost `impersonate` ability or a deleted target ends the impersonation and keeps the real user signed in.
- The session id rotates when it starts and when it stops.
- The hooks `auth:impersonation-started` and `auth:impersonation-stopped` carry `{ actorId, targetId, guard, reason?, at }`.
- Only the session guard can impersonate: a request authenticated by an API token gets `FCT_E130`. Impersonation never takes a device slot.

<!-- file: impersonation.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auth, sessionGuard } from '@factoria-js/auth'
import { currentActor } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'

interface User { readonly id: number; readonly role: 'admin' | 'member'; readonly password: string }
const users = new Map<number, User>([[1, { id: 1, role: 'admin', password: 'h1' }], [2, { id: 2, role: 'member', password: 'h2' }]])

const web = sessionGuard<User>({
  provider: { findById: async (id) => users.get(Number(id)) },
  abilities: (user) => (user.role === 'admin' ? ['impersonate'] : []),
})

test('an admin acts as a member; currentActor() stays the admin', async () => {
  await using app = await createTestApp({
    plugins: [http(), session({ store: 'memory' }), auth({ guards: { web }, default: 'web' })],
    routes: (router) => {
      router.post('/login/:id', { use: ['session'] }, async (ctx) => {
        await web.login(ctx, users.get(Number(ctx.params.id))!)
        return { ok: true }
      })
      router.post('/impersonate/:id', { use: ['session', 'auth'] }, async (ctx) => ({ as: (await web.impersonate(ctx, ctx.params.id!)).id }))
      router.get('/me', { use: ['session', 'auth'] }, (ctx) => ({ user: ctx.auth.user.id, actor: currentActor()?.id }))
    },
  })
  const cookieOf = (response: { readonly headers: Headers }) => (response.headers.get('set-cookie') ?? '').split(';')[0]!
  const signedIn = cookieOf(await app.http.post('/login/1'))
  const impersonating = cookieOf(await app.http.post('/impersonate/2', { headers: { cookie: signedIn } }))
  assert.deepEqual((await app.http.get('/me', { headers: { cookie: impersonating } })).json(), { user: 2, actor: 1 })
})
```

## 4. Policies

<!-- file: policies.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auth, authorize, definePolicy, guarded, tokenGuard } from '@factoria-js/auth'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'

interface Post { readonly id: number; readonly userId: number }
interface Member { readonly id: number }

const postPolicy = definePolicy({
  update: (user: Member, post: Post) => user.id === post.userId,
})
const posts = new Map<string, Post>([['10', { id: 10, userId: 1 }]])

test('guarded() checks the policy right before the handler', async () => {
  const tokens = tokenGuard({ provider: { findById: (id) => Promise.resolve({ id: Number(id) }) } })
  const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } })

  await using app = await createTestApp({
    plugins: [http(), database(config), auth({ guards: { api: tokens }, default: 'api' })],
    routes: (router) => {
      router.put('/posts/:id', { use: ['auth'] }, guarded(postPolicy, 'update', (ctx) => posts.get(ctx.params.id), (_ctx, post) => ({ updated: post?.id })))
      // Imperative form, for when the check depends on more than one resource:
      router.delete('/posts/:id', { use: ['auth'] }, async (ctx) => {
        await authorize(ctx, postPolicy, 'update', posts.get(ctx.params.id))
        return { deleted: true }
      })
    },
  })

  const owner = await tokens.createToken({ id: 1 }, { name: 'owner', abilities: [] })
  const other = await tokens.createToken({ id: 2 }, { name: 'other', abilities: [] })
  assert.equal((await app.http.put('/posts/10', { headers: { authorization: `Bearer ${owner.plainText}` } })).status, 200)
  ;(await app.http.put('/posts/10', { headers: { authorization: `Bearer ${other.plainText}` } })).assertProblem(403, 'FCT_E094')
})
```

`requireAbility(ability)` checks `ctx.auth.can(ability)`, so a `'*'` grant satisfies every ability. `requireAnyAbility(abilities, { exact? })` passes when the caller holds at least one listed ability. Pass `{ exact: true }` to require the ability itself: `requireAbility('server:update', { exact: true })` and `requireAnyAbility(['a', 'b'], { exact: true })` check `ctx.auth.has(ability)`, and a `'*'` grant does not satisfy them. `ctx.auth.has(ability)` is the same check as a function, for use inside a handler.

A rule returns exactly `true` to allow. An unknown action, any other return value, and a rule that throws all **deny**. `guarded()` calls `authOf(ctx)` first, so a route that forgot the `auth` middleware answers `401` instead of running the handler: the check does not depend on middleware being configured correctly.

## 5. OIDC sign-in

`oidcGuard({ issuer, clientId, clientSecret?, redirectUri, scopes?, provider })` implements the authorization code flow with PKCE (S256).

<!-- no-test -->
```ts
import { oidcGuard } from '@factoria-js/auth'

const sso = oidcGuard({
  issuer: 'https://accounts.google.com',
  clientId: process.env.OIDC_CLIENT_ID!,
  clientSecret: process.env.OIDC_CLIENT_SECRET,
  redirectUri: 'https://app.example.com/auth/callback',
  provider: {
    findById: (id) => users.find(id),
    findOrCreateFromClaims: (claims) => users.upsertBySubject(claims.sub, { email: claims.email }),
  },
})

router.get('/auth/login', { use: ['session'] }, (ctx) => sso.redirectToProvider(ctx))
router.get('/auth/callback', { use: ['session'] }, async (ctx) => {
  await sso.handleCallback(ctx) // signs in with a NEW session id
  return Response.redirect('https://app.example.com/', 302)
})
```

`redirectToProvider` stores a random `state`, `nonce` and PKCE verifier in the session and redirects. `handleCallback` then:

1. checks `state` (constant time) and that the sign-in was started in this session, less than 10 minutes ago, and not used before;
2. exchanges the code at `token_endpoint`, sending the `code_verifier`;
3. verifies the ID token signature with the provider's JWKS (**RS256 or ES256 only**; `none` and HMAC are refused), then `iss`, `aud` (with `azp` when there are several), `exp`, `iat`, `nbf` (60 s clock skew) and `nonce`;
4. calls `provider.findOrCreateFromClaims(claims)` and logs in through the session guard. Returning `undefined` or `null` refuses sign-in (`FCT_E095` in `handleCallback()`, `{ refused: true, reason }` in `handleCallbackResult()`).

Every failure is `FCT_E095` and the client sees only "sign-in failed"; the reason is in the error's `meta.reason` for logs.

To answer a refused sign-in without an error page, use `handleCallbackResult(ctx)`. It resolves `{ refused: true, reason }` for a refusal (state mismatch, provider error, invalid token) and signs nobody in. It resolves `{ refused: false, user, claims }` on success. Any other failure, such as the user lookup, still throws. `reason` is internal: it is the same text as the log's `meta.reason`, so never show it verbatim to a user.

<!-- no-test -->
```ts
router.get('/auth/callback', { use: ['session'] }, async (ctx) => {
  const outcome = await sso.handleCallbackResult(ctx)
  if (outcome.refused) return Response.redirect('https://app.example.com/login?failed=1', 302)
  return Response.redirect('https://app.example.com/', 302)
})
```

The discovery document is cached for an hour and checked to name exactly the configured issuer. Endpoints must be `https` (`http` only on loopback, for tests). Calls to the provider have a timeout (10 s) and do not follow redirects.

### Provider configuration

No provider-specific code: only `issuer` differs. Any OpenID Connect provider works.

| Provider | `issuer` | Notes |
|---|---|---|
| Google Workspace | `https://accounts.google.com` | Restrict by hosted domain in `findOrCreateFromClaims` (`claims.hd`) |
| Microsoft Entra ID | `https://login.microsoftonline.com/<tenant-id>/v2.0` | Use the tenant id, not `common`: `common` returns a different issuer per tenant and fails the exact-match check |
| Keycloak | `https://<host>/realms/<realm>` | |

Register `redirectUri` exactly as given with the provider.

### Tests without a real provider

`packages/auth/test/oidc-provider.ts` is a small in-process OIDC provider on `node:http` (discovery, `/authorize`, `/token` with a PKCE check, `/jwks`, RS256 signing) that can issue deliberately bad tokens. The suite runs the full flow against it and always closes the server in `finally`.

## 6. Two-factor sign-in (TOTP)

`totpMfa({ database, encrypter })` adds an opt-in second factor. The secret is encrypted with the app's Encrypter (`EncrypterToken`, purpose `auth.mfa`); recovery codes are stored as SHA-256 digests and each works once. Each accepted time step is recorded, so the same code cannot be used twice.

Add the migration under a new name in your `migrations` map: `totpMfaMigration()`. Failures are `FCT_E151` (401).

<!-- no-test -->
```ts
import { totpMfa, requireMfa, totpMfaMigration } from '@factoria-js/auth'

const mfa = totpMfa({ database: () => db, encrypter: container.make(EncrypterToken) })

// Setup: show `uri` as a QR code, keep the recovery codes for the user (shown once).
const { uri, recoveryCodes } = await mfa.enrol(user, 'ann@example.test', 'Factoria')
await mfa.confirm(user, '123456') // a current code from the app

// After the password step, before any data is shown:
await mfa.begin(ctx, user)
await mfa.verify(ctx, user, '654321') // a TOTP code or a recovery code

// Routes that need the second factor:
router.get('/account', { use: ['session', 'auth', requireMfa(mfa)] }, handler)
```

Rate limiting: put `attemptLimiter` from `@factoria-js/security` in front of `verify`, keyed by the user id, so repeated wrong codes lock the attempt out.

## 7. Passkeys (WebAuthn)

`passkeys({ database, rpId, rpName, origins })` is the server side of WebAuthn. Challenges are random, stored in the session and single-use with a 5-minute TTL. A registration accepts `none` attestation, and `packed` self-attestation is recorded but its trust chain is not verified. Assertions verify ES256, RS256 or Ed25519 signatures, the RP id hash, the UP flag (and UV when `userVerification` is set), and that the signature counter increases. Failures are `FCT_E152` (401).

Add `passkeysMigration()` to your `migrations` map.

<!-- no-test -->
```ts
import { passkeys, passkeysMigration } from '@factoria-js/auth'

const webauthn = passkeys({ database: () => db, rpId: 'app.example.com', rpName: 'Factoria', origins: ['https://app.example.com'] })

router.post('/passkeys/register/options', { use: ['session', 'auth'] }, (ctx) => webauthn.registrationOptions(ctx, ctx.auth.user, 'Ann'))
router.post('/passkeys/register', { use: ['session', 'auth'] }, (ctx) => webauthn.verifyRegistration(ctx, ctx.auth.user, ctx.body))
router.post('/passkeys/login/options', { use: ['session'] }, (ctx) => webauthn.authenticationOptions(ctx))
router.post('/passkeys/login', { use: ['session'] }, async (ctx) => {
  const { userId } = await webauthn.verifyAuthentication(ctx, ctx.body)
  await web.login(ctx, await users.find(userId))
  return { ok: true }
})
```

Browser helper (docs only): convert the JSON options to `ArrayBuffer` fields, then call the browser API and send the result back as base64url.

<!-- no-test -->
```ts
const toBuffer = (value: string) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer

const options = await fetch('/passkeys/login/options', { method: 'POST' }).then((r) => r.json())
const credential = (await navigator.credentials.get({
  publicKey: { ...options, challenge: toBuffer(options.challenge), allowCredentials: options.allowCredentials.map((c: { id: string }) => ({ ...c, id: toBuffer(c.id) })) },
})) as PublicKeyCredential
const response = credential.response as AuthenticatorAssertionResponse
const b64 = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
await fetch('/passkeys/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    id: credential.id,
    response: { clientDataJSON: b64(response.clientDataJSON), authenticatorData: b64(response.authenticatorData), signature: b64(response.signature) },
  }),
})
```

## 8. Magic login links

`magicLinks({ database, session, findById, baseUrl })` creates a single-use login link. The token is 32 random bytes, and only its SHA-256 hash is stored, with an expiry. `consume()` deletes the row before it signs the user in, so a second use fails. Any failure is `FCT_E153` (401). `redirect` must be a same-site path; protocol-relative and absolute URLs are refused.

The module does not send mail. Send the returned URL with `@factoria-js/mail`, as you would any other mail.

<!-- no-test -->
```ts
import { magicLinks, magicLinksMigration } from '@factoria-js/auth'
import { mail } from '@factoria-js/mail' // your mailer; see the @factoria-js/mail README

const links = magicLinks({ database: () => db, session: web, findById: (id) => users.find(id), baseUrl: 'https://app.example.com/login/magic' })

router.post('/login/link', async (ctx) => {
  const user = await users.findByEmail(ctx.body.email)
  if (user !== undefined) {
    const { url } = await links.create(user, { ttlMs: 15 * 60 * 1000, redirect: '/dashboard' })
    await mail.send({ to: user.email, subject: 'Your sign-in link', text: url })
  }
  return { sent: true } // the same answer for unknown addresses
})
router.get('/login/magic', { use: ['session'] }, async (ctx) => {
  const { redirect } = await links.consume(ctx, String(ctx.query.token))
  return Response.redirect(new URL(redirect, 'https://app.example.com'), 302)
})
```

## Public entry point

`packages/auth/src/index.ts`

```ts
/** Public API of `@factoria-js/auth`. */
export type * from './contracts.ts'
export { authOf } from './errors.ts'
export { authenticate, requireAbility, requireAnyAbility } from './middleware.ts'
export { anyOf } from './any-of.ts'
export { lazyGuard } from './lazy-guard.ts'
export { oidcGuard } from './oidc-guard.ts'
export { auth } from './plugin.ts'
export { authorize, definePolicy, guarded } from './policy.ts'
export { ormUserProvider } from './providers.ts'
export type { FindableModel, OrmUserProviderOptions } from './providers.ts'
export { IMPERSONATE_ABILITY, IMPERSONATING_STATE, sessionGuard } from './session-guard.ts'
export { sharedSecretGuard } from './shared-secret-guard.ts'
export { passwordAuth, passwordResets } from './password.ts'
export { AUTH_FILES, writeAuthScaffold } from './make-auth.ts'
export type { PasswordAuthOptions, PasswordProvider, PasswordResetOptions, PasswordUser } from './password.ts'
export { tokenGuard } from './token-guard.ts'
export { totp, base32Decode, base32Encode } from './totp.ts'
export type { TotpOptions, TotpUriOptions } from './totp.ts'
export { CBOR_LIMITS, CborError, decodeCbor } from './cbor.ts'
export type { CborValue } from './cbor.ts'
export { MFA_SESSION_KEYS, MFA_TABLE, requireMfa, totpMfa, totpMfaMigration } from './mfa.ts'
export type { MfaEnrolment, MfaStatus, TotpMfaOptions } from './mfa.ts'
export { PASSKEYS_TABLE, passkeys, passkeysMigration } from './passkeys.ts'
export type { AuthenticationOptions, AuthenticationResponse, PasskeysOptions, PasskeyRecord, RegistrationOptions, RegistrationResponse } from './passkeys.ts'
export { MAGIC_LINKS_TABLE, magicLinks, magicLinksMigration } from './magic-links.ts'
export type { MagicLink, MagicLinkConsumed, MagicLinkOptions, MagicLinksOptions } from './magic-links.ts'
```
