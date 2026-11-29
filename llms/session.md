# @factoria-js/session

- **Version**: `1.0.2`
- **Directory**: `packages/session`
- **Description**: Factoria sessions: server-side session store (database or memory), secure cookies, id regeneration, flash data

## README

# @factoria-js/session

Server-side sessions for Factoria. The browser holds an opaque id in a cookie; the data lives in a store (the database by default).

- Id: 32 random bytes, base64url (43 characters). A cookie value of any other shape is ignored before it reaches the store.
- Cookie defaults: `fct_session`, `Secure; HttpOnly; SameSite=Lax; Path=/`, 2 hour lifetime.
- A request that never writes to the session sets no cookie and writes no row.
- The idle timeout slides: a used session is refreshed once half of it has passed.

## 1. Install the plugin

<!-- no-test -->
```ts
// factoria.config.ts
import { database } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import dbConfig from './config/database.ts'

export default {
  plugins: [http(), database(dbConfig), session({ cookie: { maxAgeMs: 8 * 60 * 60 * 1000 } })],
}
```

The plugin registers the named middleware `session`. Put `use: ['session']` on a route or group (or list it in the global `middleware`). Reading `ctx.session` on a route without it fails with `FCT_E090`.

| Option | Default | Meaning |
|---|---|---|
| `store` | `'database'` | `'database'`, `'memory'` (tests), or your own `SessionStore` |
| `cookie.name` | `fct_session` | |
| `cookie.secure` | `true` | Turn off only for plain-HTTP local development |
| `cookie.httpOnly` | `true` | |
| `cookie.sameSite` | `'Lax'` | `'None'` requires `secure` |
| `cookie.path` | `/` | |
| `cookie.maxAgeMs` | 2 hours | |
| `idleTimeoutMs` | `cookie.maxAgeMs` | |
| `shareFlash` | `[]` | Flash keys automatically shared with `ctx.view.share(key, value)` on the next request |

The database store keeps `factoria_sessions(id, data, expires_at)` and creates it on first use.

## 2. Use it

<!-- file: sessions.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'

test('a counter that survives requests, and a login that changes the id', async () => {
  await using app = await createTestApp({
    plugins: [http(), session({ store: 'memory' })],
    routes: (router) => {
      router.get('/count', { use: ['session'] }, ({ session: s }) => {
        const count = s.get<number>('count', 0) + 1
        s.put('count', count)
        return { count }
      })
      router.post('/login', { use: ['session'] }, async ({ session: s }) => {
        s.put('userId', 7)
        await s.regenerate() // always on login: stops session fixation
        return { ok: true }
      })
    },
  })

  const first = await app.http.get('/count')
  const header = first.headers.get('set-cookie') ?? ''
  assert.match(header, /Secure/)
  assert.match(header, /HttpOnly/)
  assert.match(header, /SameSite=Lax/)

  const cookie = header.split(';')[0] ?? ''
  assert.equal((await app.http.get('/count', { headers: { cookie } })).json<{ count: number }>().count, 2)

  const login = await app.http.post('/login', { headers: { cookie } })
  assert.notEqual((login.headers.get('set-cookie') ?? '').split(';')[0], cookie)
})
```

## 3. The `ctx.session` API

| Call | Does |
|---|---|
| `get(key, fallback?)` | Reads a value (including flash data from the previous request) |
| `put(key, value)` | Writes a JSON-serializable value |
| `forget(key)` | Removes a value |
| `pull(key)` | Reads a value like `get()`, then removes it (optional on the `Session` type) |
| `flash(key, value)` | Readable with `get()` on the **next** request only |
| `flashInput(input, options?)` | Flashes form `input` for `old()` on the next request, stripping sensitive keys (`password`, `token`, `secret`, etc.) (optional on `Session`) |
| `old(key, fallback?)` | Reads a field (or dotted path like `'address.city'`) from flashed form input (optional on `Session`) |
| `all()` | A copy of every value |
| `regenerate()` | New id, same data; the old id is deleted. **Call it on login** |
| `invalidate()` | Logout: deletes the data now and clears the cookie |
| `id`, `isNew` | The current id; whether the request arrived without a valid session |
| `claimDevice(userId)` | Claims a device slot on sign-in (see below); does nothing without `deviceLimit`. Optional on the `Session` type, always present on the middleware's sessions (`DeviceSession`) |

`pull(key)` is for values you use once, such as a one-time message or token: it returns what `get(key)` would return and removes the key in the same step, so a second `pull(key)` gives `undefined`. A flash value pulled on the next request is gone after that request too.

### Sharing flash with views and flashing old input

Pass `shareFlash: ['notice', 'errors']` to `session()` (or use the `shareFlash(['notice', 'errors'])` middleware on specific routes) to copy those flash keys into `ctx.view.share()` on the next request when `@factoria-js/view` is installed.

Use `s.flashInput(body)` (or `flashInput(s, body)`) before redirecting back after a validation failure, and `s.old('email')` (or `old(s, 'email')`) when rendering the form. Keys matching sensitive fragments (`password`, `passwd`, `passphrase`, `secret`, `token`, `authorization`, `cookie`, `apikey`, `privatekey`, `credential`, `appkey`, `sessionid`, normalized without `-`/`_`) and any fields in `options.except` are never flashed.

```ts
import { flashInput, old, session } from '@factoria-js/session'
import type { Session } from '@factoria-js/session'

export const plugin = session({ store: 'memory', shareFlash: ['notice', 'errors'] })

export function handleInvalid(s: Session, body: Record<string, unknown>) {
  flashInput(s, body) // `password`, `csrf_token`, etc. are omitted
  return old<string>(s, 'email', '')
}
```

## 4. Device-session limits

Opt in with `session({ deviceLimit: { limits: { web: 2, mobile: 1 } } })` to allow at most N signed-in sessions per user and device kind. `@factoria-js/auth`'s `sessionGuard().login()` claims the slot, so most apps add no code.

| Option | Default | Meaning |
|---|---|---|
| `limits` | (required) | Sessions per kind. A kind without an entry gets `default` |
| `default` | (no limit) | The limit of every kind that has no entry in `limits` |
| `total` | (no limit) | Sessions per user across every kind together |
| `classify(request)` | User-Agent: `mobile` for phones and tablets, else `web` | The kind of the signing-in device |
| `idleMs` | the session idle timeout | A slot unused this long frees itself |
| `mode` | `'enforce'` | `'monitor'` allows and logs a warning, `'off'` keeps no slots |
| `evict` | (refuse) | `'oldest'`: over the limit, sign out the oldest session of that kind instead of refusing |

- **The User-Agent is untrusted.** The client chooses it, so it only decides which limit applies. Adding `Mobi` turns a desktop into a "mobile" device. To cap what one account can open, set `total` (and `default`, so an unexpected kind is not unlimited): `{ limits: { web: 2, mobile: 1 }, default: 1, total: 3 }`.
- In `enforce` mode, a sign-in over the limit fails with `FCT_E131` (409) and stays signed out. With `evict: 'oldest'` the oldest session is signed out on its next request instead: the oldest of that kind for a kind limit, then the oldest of any kind for `total`.
- Signing out frees the slot at once. Signing in again on the same browser keeps its slot.
- The store keeps one record per user, under `devices:<hash of the user id>`. Each slot holds a SHA-256 of the session id (never the id), the kind and two timestamps.
- The claim is atomic: the admission decision runs inside `SessionStore.update`, which is one synchronous step in the memory store and a compare-and-set (re-merged on a lost race) in the database store. Devices signing in at the same moment never exceed the limit (tested with concurrent sign-ins on both stores). A custom store without `update` gets the same logic without that guarantee.
- An impersonating admin (see `@factoria-js/auth`) never takes a slot.

<!-- file: devices.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { http } from '@factoria-js/http'
import { session } from '@factoria-js/session'
import { createTestApp } from '@factoria-js/testing'

test('one web session per user: the second sign-in gets 409', async () => {
  await using app = await createTestApp({
    plugins: [http(), session({ store: 'memory', deviceLimit: { limits: { web: 1 } } })],
    routes: (router) => {
      router.post('/login', { use: ['session'] }, async ({ session: s }) => {
        await s.regenerate()
        // Optional on the Session type; the session middleware always provides it.
        await s.claimDevice?.(42)
        s.put('user', 42)
        return { ok: true }
      })
    },
  })
  assert.equal((await app.http.post('/login')).status, 200)
  ;(await app.http.post('/login')).assertProblem(409, 'FCT_E131')
})
```

## Notes and limits

- Concurrent requests of one browser are merged key by key: a save re-reads the stored session and applies only the keys that request `put` or `forget` (and its `flash`), so request A setting `cart` and request B setting `theme` both stick. Two requests writing the **same** key still conflict: the later save wins. A key one request forgets stays gone unless the other request put it.
- After `invalidate()` or `regenerate()` the old id is deleted; an overlapping request on that id saves nothing and does not bring it back.
- If a handler throws, nothing is saved.
- `SessionStore` is three methods (`read`, `write`, `destroy`) plus an optional `update(id, merge)` that reads, merges and writes one id atomically. Both built-in stores have it (the database store uses compare-and-set on `expires_at`, no schema change: a lost round retries after a random, growing wait, up to 16 attempts within 1.5 s, then fails with `FCT_E090`). A request that changed nothing and only slides the idle timeout never fails on a conflict: when a parallel request already refreshed or saved the row, it skips. A custom store without `update` still gets the per-key merge, but two saves that overlap exactly can lose a change. Stores hold a record and an `expiresAt`; the middleware does the clock arithmetic.
- The cookie value is the id and nothing else. It is not signed, because the store lookup is the check and a guessed id is a 256-bit guess.

## Public entry point

`packages/session/src/index.ts`

```ts
/** Public API of `@factoria-js/session`. */
export type * from './contracts.ts'
export { OLD_INPUT_KEY, SENSITIVE_INPUT_FRAGMENTS, flashInput, old } from './input.ts'
export { createSessionMiddleware, newSessionId, sessionOf, shareFlash } from './middleware.ts'
export { session } from './plugin.ts'
export { databaseSessionStore, memorySessionStore } from './stores.ts'
export { classifyDevice, hashSessionId } from './devices.ts'
```
