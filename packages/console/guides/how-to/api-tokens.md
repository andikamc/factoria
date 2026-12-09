<!-- Copied from docs/how-to/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# How to issue API tokens

The `token` guard of `@factoria-js/auth` gives each machine client its own token with a list of abilities.

<!-- no-test -->
```ts
import { auth, ormUserProvider, requireAbility, tokenGuard } from '@factoria-js/auth'
import { User } from './app/models/user.ts'

const api = tokenGuard({ provider: ormUserProvider(User) })
export const authPlugin = auth({ guards: { api }, default: 'api' })

// Create one, for example from a console command. The plain text is shown once:
const { plainText } = await api.createToken(user, { name: 'ci-deploy', abilities: ['server:update'] })

// Protect a route: 401 without a valid token, 403 without the ability.
router.post('/servers/:id', { use: ['auth:api', requireAbility('server:update')] }, handler)
```

- Clients send `Authorization: Bearer fct_<id>.<secret>`.
- Only a SHA-256 of the secret is stored, in `factoria_api_tokens`. SHA-256 is correct here because the secrets are long and random, unlike passwords, and checking them stays fast on every request. The comparison runs in constant time.
- A token without `server:update` is refused with 403 `FCT_E094` on a route that requires it. An unknown, revoked, or expired token gets 401 `FCT_E093`.
- `revokeToken(id)` revokes one token. `revokeAllTokens(user)` revokes every token of a user.
- `pruneExpired()` deletes expired tokens; `pruneExpired({ user })` deletes only that user's expired tokens. `fct auth:token:prune` runs it from the CLI.
- Token ids never start with `-`, so `fct auth:token:revoke <id>` always takes them as an argument. An id issued before `@factoria-js/auth` 1.12 that starts with `-` can be passed after `--`.

**Policies.**
- An ability says what a token may do in general. A policy says whether this user may act on this record.
- Wrap the handler with `guarded(policy, 'update', loadPost, handler)`. The check then runs right before the handler, so it still holds when someone forgets a middleware.
