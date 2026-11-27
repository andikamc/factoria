# api-starter

A [Factoria](https://docs.factoria.id) app, a JSON API. TypeScript runs directly on Node.js 26: there is no build step in development.

## About this app

<!-- What it does, who uses it, where it runs. -->

## Run it

```sh
cp .env.example .env    # then set APP_KEY: the command to make one is in the file
pnpm install
pnpm dev                # http://localhost:3000/ping
pnpm test
```

## Where things go

| Path | What |
|---|---|
| `app/routes.ts` | Every route; `pnpm fct route:list` prints them |
| `app/controllers/` | Request handlers, one controller per resource |
| `app/models/` | ORM models: the columns are the schema |
| `app/validators/` | Input schemas for forms and JSON bodies |
| `app/middleware/` | Code that runs around routes |
| `database/migrations/` | Schema changes only, applied by `pnpm fct migrate` |
| `database/seeders/` | Rows the app needs (roles, settings, lookups), rerunnable, written by `pnpm fct db:seed` |
| `tests/` | `node:test` tests |
| `factoria.config.ts` | Plugins and settings, read from the environment |
| `storage/` | SQLite file, compiled views, logs: never committed |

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
docker build -t api-starter .
```

The image runs as a non-root user and reports health on `/health/live`. Set `APP_ENV=production`, `APP_KEY` and the `DB_*` variables as real environment variables: `.env` files are not read in production.
