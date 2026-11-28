# Working on this app (for AI coding agents)

This is a Factoria app: a TypeScript backend framework that runs `.ts` directly on Node.js 26. The framework is the
`@factoria-js/*` packages in `node_modules`. Your own code is `app/`, `config/`, `database/`, `resources/`,
`tests/` and `factoria.config.ts`.

## Look the framework up in its docs, not its code

Do not read, grep or list files under `node_modules/@factoria-js/`. Ask the docs, which are built from the installed
packages and so describe exactly the version this app runs:

| You want | Run | MCP tool (`fct mcp`) |
|---|---|---|
| How to do something | `npx fct docs "<words>"` (add `--package orm` to narrow) | `docs_search` |
| One section or export in full | `npx fct docs --read "<id>"` (ids come from a search) | `docs_read` |
| A function's or type's signature and doc comment | `npx fct docs --api createConnectionRegistry` | `api_lookup` |
| What an `FCT_E…` error means and how to fix it | `npx fct explain FCT_E070` | `explain_error` |

Add `--json` to any `fct` command for machine-readable output.

In Claude Code this is enforced: reads of `node_modules/@factoria-js/` are blocked and the block message names the docs
command to run instead. If the docs truly do not answer a question, say which question in your reply, so the docs can
be extended; the user can then allow source reads for a session with `FACTORIA_ALLOW_SOURCE=1`.

## Then the app itself

The CLI reads this project, so it is always current:

- `npx fct route:list --json`, `npx fct config:show <path> --json`, `npx fct plugin:list`, `npx fct about`.
- `npx fct check`: system checks, `--deploy` for production readiness.
- `npx fct docs:mcp` (registered in `.mcp.json`) serves the docs tools above; with `@factoria-js/mcp` installed,
  `npx fct mcp` serves them too, plus `app_info`, `list_routes`, `database_schema`, `config` and `last_error`.

## Conventions this app follows

- **Migrations change the schema, seeders write rows.** `database/migrations` creates and alters tables only. Rows the
  app needs (roles, permissions, settings, lookup values) go in `database/seeders` as a rerunnable `defineSeeder()`
  (`firstOrCreate` / `updateOrCreate`), run with `npx fct db:seed`. Never insert data from a migration.
- **New tables come from models.** Change `app/models`, then `npx fct make:migration <name> --diff` writes the migration.
- **Look before writing.** `npx fct docs "<what you are about to build>"` first: the framework usually has it.

The docs site has the same content for people: https://docs.factoria.id
