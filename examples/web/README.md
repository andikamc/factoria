# web-starter

A [Factoria](https://docs.factoria.id) app with server-rendered pages. TypeScript runs directly on Node.js 26: there is no build step in development.

## About this app

<!-- What it does, who uses it, where it runs. -->

## Run it

```sh
cp .env.example .env    # then set APP_KEY: the command to make one is in the file
pnpm install
pnpm fct migrate        # creates the tables in storage/app.db (SQLite)
pnpm dev                # http://localhost:3000, reloads on change
pnpm test
```

## Where things go

| Path | What |
|---|---|
| `app/routes.ts` | Every route; `pnpm fct route:list` prints them |
| `app/controllers/` | Request handlers, one controller per resource (`post.ts` is the reference) |
| `app/models/` | ORM models: the columns are the schema (`post.ts`) |
| `app/validators/` | Input schemas for forms and JSON bodies (`post.ts`) |
| `app/middleware/` | Code that runs around routes (`share-layout-data.ts`) |
| `database/migrations/` | Schema changes only, applied by `pnpm fct migrate` |
| `database/seeders/` | Rows the app needs (roles, settings, lookups), rerunnable, written by `pnpm fct db:seed` |
| `resources/views/` | Pages (`.tpl.html`): `layouts/`, `components/`, one folder per resource |
| `tests/` | `node:test` tests; `tests/support/app.ts` boots the app on an in-memory database |
| `factoria.config.ts` | Plugins and settings, read from the environment |
| `storage/` | SQLite file, compiled views, logs: never committed |

## Add a feature like `posts`

1. Model: `pnpm fct make:model Invoice` writes `app/models/invoice.ts`; add its columns there.
2. Migration: `pnpm fct make:migration create_invoices --diff` writes it from the model; `pnpm fct migrate` applies it.
3. Input: a schema in `app/validators/`, like `post.ts`.
4. Controller: `pnpm fct make:controller Invoice` writes `app/controllers/invoice.ts` and its test; shape it like `post.ts` and mount it in `app/routes.ts`.
5. Views: `resources/views/invoices/`, starting from `@layout('layouts.app')`.
6. Tests: copy `tests/posts.test.ts`; `testApp()` gives each test a fresh database.

When the reference feature has served its purpose, delete `posts` (model, migration, validator, controller, views, test) and its links in `app/routes.ts` and `layouts/app.tpl.html`.

## Commands

```sh
pnpm fct route:list         # routes, names, middleware
pnpm fct migrate            # run migrations   (migrate:status, migrate:rollback)
pnpm fct make:<thing>       # controller, model, migration, middleware, command, test
pnpm fct check              # system checks    (--deploy before going to production)
pnpm typecheck
```

## Look things up

- `pnpm fct docs "<what you want>"`: the framework docs for the version installed here, offline.
- `pnpm fct explain FCT_E070`: what an error code means and how to fix it.
- https://docs.factoria.id: guides, how-tos and every package.

AI coding agents are set up to use the same docs (`AGENTS.md`); see "Set up AI coding agents" in the docs.

## Deploy

```sh
docker build -t web-starter .
```

The image runs as a non-root user and reports health on `/health/live`. Set `APP_ENV=production`, `APP_KEY`, `CSRF_SECRET` and the `DB_*` variables as real environment variables: `.env` files are not read in production.
