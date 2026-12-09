<!-- Copied from docs/tutorial/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# Tutorial: from `fct new` to a deployed app

This tutorial takes you from an empty folder to a running container. It takes about 30 minutes. You build a small notes API with a database table, a validated route, a test, and a Docker image. Each code block below is type-checked against the framework in CI. The block marked as a test also runs.

## 1. Create the project

`@factoria-js/*` comes from GitHub Packages (`npm.pkg.github.com`), which asks for a token even for a public package. The project `.npmrc` that `fct new` writes already points there; the token goes in your own `~/.npmrc` as a GitHub token with `read:packages`.

```sh
fct new notes --api     # JSON only; without --api you get the web kit with pages
cd notes
pnpm install
pnpm test        # the generated GET /ping test passes with no edits
pnpm dev         # fct serve --watch: http://localhost:3000/ping → pong
```

What you got:
- `factoria.config.ts` with `http()`, `database()` (SQLite in `storage/app.db`, the default engine), `orm()` and `health()`.
- `app/routes.ts` with the routes.
- `tests/` with the tests.
- A `Dockerfile` and a CI workflow.

## 2. Add a model and its table

```sh
fct make:model Note --migration
```

Give the model its columns:

<!-- file: app/models/note.ts -->
```ts
import { Model, col } from '@factoria-js/orm'

export class Note extends Model.define('notes', {
  id: col.increments(),
  title: col.string(120),
  body: col.text().nullable(),
  createdAt: col.timestamp().autoCreate(),
}) {}
```

Then let the framework write the migration from the model, and run it:

```sh
fct make:migration create_notes --diff   # compares app/models with the database
fct migrate
```

## 3. Add a validated route

<!-- file: app/routes.ts -->
```ts
import { defineRoutes } from '@factoria-js/http'
import { schema } from '@factoria-js/validator'
import { Note } from './models/note.ts'

const NewNote = schema.object({ title: schema.string().min(1).max(120), body: schema.string().optional() })

export default defineRoutes((router) => {
  router.get('/ping', () => 'pong')
  router.get('/notes', async () => (await Note.query().orderBy('id', 'desc').limit(50).get()).map((note) => note.toJSON()))
  // The body is validator output, so create() accepts it. Unknown fields are already gone.
  router.post('/notes', { body: NewNote }, async ({ body, response }) => response.created((await Note.create(body)).toJSON()))
})
```

A body that fails the schema gets `422` with the failing fields in `errors`, without any code from you.

## 4. Test it

<!-- file: tests/notes.test.ts -->
```ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import { useDatabase } from '@factoria-js/orm'
import { createTestApp } from '@factoria-js/testing'
import routes from '../app/routes.ts'

test('POST /notes stores a note, and a bad body is a 422', async () => {
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
  await db.rawQuery('create table notes (id integer primary key autoincrement, title varchar(120) not null, body text, created_at timestamptz)')
  useDatabase(db)
  await using app = await createTestApp({ plugins: [http()], routes: (router) => routes.register(router) })

  const created = await app.http.post('/notes', { json: { title: 'First', isAdmin: true } })
  created.assertStatus(201)
  assert.equal(created.json<{ title: string }>().title, 'First')
  assert.equal('isAdmin' in created.json<object>(), false, 'unknown fields never reach the model')

  const invalid = await app.http.post('/notes', { json: { title: '' } })
  invalid.assertStatus(422)

  assert.equal((await app.http.get('/notes')).json<unknown[]>().length, 1)
  await db.close()
})
```

```sh
pnpm test
```

## 5. Check it before deploying

```sh
fct check --deploy   # fails without APP_KEY, with debug on, or with an unreachable database
fct route:list
```

## 6. Build and run the container

```sh
fct build --docker
docker build -t notes .
docker run --rm -p 3000:3000 -e APP_ENV=production -e APP_KEY=base64:… notes
curl localhost:3000/health/ready   # 200 once the database answers
```

- **The image.** It runs as the non-root `node` user and contains no `.env` files. All configuration comes from env vars. `fct build` minifies the compiled files and writes a `.js.map` beside each one, and the image starts Node with `--enable-source-maps`, so an error trace names your `.ts` lines.
- **Shutdown.** On `SIGTERM`, `/health/ready` turns 503 at once, and in-flight requests still finish.
- **A server database.** To switch from SQLite, set `DB_CONNECTION=mysql` or `DB_CONNECTION=postgres` with a `DATABASE_URL`. No code changes. See [Choose a database engine](../how-to/database-engine.md).

## Next

- [Protect a browser app](../how-to/secure-browser-app.md): sessions, CSRF and rate limits.
- [Sign in with OIDC](../how-to/oidc-sign-in.md) and [Issue API tokens](../how-to/api-tokens.md).
- Background work: [queue](https://docs.factoria.id/packages/queue) and [scheduler](https://docs.factoria.id/packages/scheduler); search: [search](https://docs.factoria.id/packages/search); realtime: SSE and WebSocket in [http](https://docs.factoria.id/packages/http) and [broadcast](https://docs.factoria.id/packages/broadcast).
- Every package: [docs index](https://docs.factoria.id#packages).
- [Install and update Factoria](../how-to/install-and-update.md): updating the framework, and what to do when an old version stays installed.
- [Deploy with Docker](../how-to/deploy-docker.md): migrations, health checks and shutdown in detail.
