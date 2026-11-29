# 11. Application structure

```text
app/
  routes.ts          # the app's routes (fct new writes GET /ping)
  controllers/  middleware/  models/  policies/  jobs/  commands/  providers/
bin/server.ts        # the server entry: fct serve and fct start run it
bin/worker.ts        # queue worker entry (pnpm worker); written only by fct new --queue
config/              # typed config modules imported by factoria.config.ts
database/
  migrations/        # fct migrate, fct make:migration
  seeders/           # fct db:seed
resources/views/     # .tpl.html templates; components/ for <x-…>
lang/                # @factoria-js/i18n catalogs: <locale>.json
public/              # static files; Vite builds into public/build (web kit: app.js, served at /app.js)
storage/             # SQLite file, compiled views, uploads (git-ignored)
tests/
factoria.config.ts    # name, plugins, entry
.env.example         # every variable the framework reads, placeholders only
.npmrc               # @factoria-js/* comes from GitHub Packages; never a token
pnpm-workspace.yaml  # supply-chain policy; @factoria-js/* is excluded from the one-day release delay
AGENTS.md            # for AI coding agents: docs before framework code (CLAUDE.md, GEMINI.md point here)
```

`fct new` creates every folder above, each with a `.gitkeep` that says what goes there, so the layout is visible from the first commit. The default paths are the ones the packages read (`@factoria-js/orm` loads `app/models`, `@factoria-js/database` runs `database/migrations`, `@factoria-js/template` reads `resources/views`), so registering a package needs no path settings. [`examples/api`](../../examples/api) is that generated project, kept in sync with the generator by a test.

## Environment

- `fct serve` loads `.env`, then `.env.<APP_ENV>` (default `.env.local`), through Node's own `--env-file`. A later file wins; a variable already set in the shell wins over both.
- `fct start` and production read the process environment only: no file is loaded, nothing is baked in by `fct build`. Encrypted files from `fct env:encrypt` are decrypted at deploy time.
- `.env` and `.env.*` are git-ignored; only `.env.example` and `.env.encrypted` may be committed.

- Internal imports use `package.json` subpath imports (`#app/*`, `#config/*`) with an explicit `.ts` extension, because Node does not read tsconfig `paths`.
- Logs go to stdout as JSON.
- Admin tasks run as one-off `fct` commands.
