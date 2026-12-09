# @factoria-js/console

- **Version**: `1.1.0`
- **Directory**: `packages/console`
- **Description**: Factoria console: the fct CLI, defineCommand, inspection commands, fct check

## README

# @factoria-js/console

`@factoria-js/console` provides the `fct` command kernel, command definition helpers, argument parsing, project loading, and agent-aware output. The repository CLI entrypoint is `node packages/console/src/bin/fct.ts`; after installation in a project environment, the command is `fct`. The examples below are checked against the public exports and types (**tested**).

## 1. Install

Install from GitHub Packages: an app from `fct new` already has `@factoria-js:registry=https://npm.pkg.github.com/` in its `.npmrc`, and needs a GitHub token with `read:packages` in `~/.npmrc`. In this monorepo, run CLI commands from the repository with `node packages/console/src/bin/fct.ts`. The license is MIT ([`LICENSE`](https://github.com/andikamc/factoria/blob/main/LICENSE)).

## 2. Built-in commands

The following twenty-eight commands are registered by `createKernel()`. Plugins add more once they are registered (for example `migrate` from `@factoria-js/database`, `make:model` from `@factoria-js/orm`, `queue:work` from `@factoria-js/queue`, `mcp` from `@factoria-js/mcp`). Run `fct <command> --help` for the command’s full usage.

| Command | Arguments and command flags | Example |
|---|---|---|
| `about` | None | `node packages/console/src/bin/fct.ts about` |
| `add` | Required `<name>`; `--yes`/`-y`, `--dry-run`, `--skip-install` | `node packages/console/src/bin/fct.ts add http` |
| `build` | `--out <dir>` (default `dist`), `--no-minify`, `--no-sourcemap`, `--sources-content` (with source maps: embed the original TypeScript in each `.js.map`; off by default), `--no-cache` (ignore `.factoria/cache` and recompile everything), `--no-views` (skip `dist/views/`), `--docker`, `--check` (with `--docker`: fail when the Dockerfile copies a missing path or leaves out a `resources`, `public` or `lang` folder the project has), `--node-image <image>` (with `--docker`, default `node:26-alpine`), `--sea` (with optional `--entry`) | `node packages/console/src/bin/fct.ts build --docker` |
| `check` | `--deploy`; repeatable `--skip <check-id>` | `node packages/console/src/bin/fct.ts check --deploy --skip core.app_key` |
| `config:show` | Optional `[path]` | `node packages/console/src/bin/fct.ts config:show app.name` |
| `doctor` | `--docker` (also check Docker and leftover engine volumes), `--json` | `node packages/console/src/bin/fct.ts doctor --docker` |
| `env:check` | None | `node packages/console/src/bin/fct.ts env:check` |
| `env:example` | `--stdout` (print instead of writing), `--check` (exit 1 when a declared key is missing from `.env.example`), `--force` (overwrite an existing file), `--include-core` (also include `@factoria-js/core` variables under `# ── App ──`) | `node packages/console/src/bin/fct.ts env:example --include-core` |
| `explain` | Required `<code>` | `node packages/console/src/bin/fct.ts explain FCT_E040` |
| `hooks:install` | `--force` (overwrite an existing `.githooks/pre-commit`) | `node packages/console/src/bin/fct.ts hooks:install` |
| `make:backfill` | Required `<Name>` | `node packages/console/src/bin/fct.ts make:backfill OrderTotals` |
| `make:command` | Required `<name:part>` | `node packages/console/src/bin/fct.ts make:command report:daily` |
| `make:controller` | Required `<Name>` | `node packages/console/src/bin/fct.ts make:controller BlogPost` |
| `make:middleware` | Required `<name>` (kebab-case) | `node packages/console/src/bin/fct.ts make:middleware request-id` |
| `make:plugin` | Required `<name>`; optional `--dir <directory>` | `node packages/console/src/bin/fct.ts make:plugin @acme/audit` |
| `make:provider` | Required `<Name>` | `node packages/console/src/bin/fct.ts make:provider Mail` |
| `make:test` | Required `<name>` (kebab-case) | `node packages/console/src/bin/fct.ts make:test checkout` |
| `new` | Required `<name>`; `--web` (default) or `--api` (`--kit=web\|api` also works), `--dir <directory>` | `node packages/console/src/bin/fct.ts new blog` |
| `plugin:list` | None | `node packages/console/src/bin/fct.ts plugin:list` |
| `repl` | None; boots the app | `node packages/console/src/bin/fct.ts repl` |
| `route:list` | None | `node packages/console/src/bin/fct.ts route:list` |
| `route:types` | None; needs the `http()` plugin and `@factoria-js/http` installed in the project | `node packages/console/src/bin/fct.ts route:types` |
| `serve` | `--watch`; optional `--entry <file>` | `node packages/console/src/bin/fct.ts serve --watch` |
| `start` | `--out <dir>`, optional `--entry <file>`, `--permission` with `--allow-write <dirs>` | `node packages/console/src/bin/fct.ts start --permission --allow-write storage` |
| `upgrade` | `--to <version>`, `--dry-run` | `node packages/console/src/bin/fct.ts upgrade --to 2.0.0 --dry-run` |

`fct doctor` checks a project before debugging anything else: the Node version against `engines.node`, that `factoria.config.ts` is found, that every installed `@factoria-js/*` package meets the `@factoria-js/*` peer ranges of the others, that exactly one lockfile exists, that `APP_KEY` is not left empty and `APP_DEBUG` is off in production, every key `.env.example` promises is set in `.env`, and with `--docker` that Docker is reachable and no test volumes are filling the disk. It never boots the app, so it works on a project that would not start; a `fail` exits 1 and `--json` prints the findings **(tested)**.

`fct serve` runs the server entry (`entry` in `factoria.config.ts`, default `bin/server.ts`) directly from `.ts` with Node, and sets `APP_ENV=local` unless it is already set, so the development error page is on. It loads `.env` and then `.env.<APP_ENV>` when they exist, with Node's `--env-file`; variables already set in the shell win **(tested)**. `--watch` adds `node --watch` plus watch paths for `factoria.config.ts`, `app/`, `config/`, `routes/` and `start/` when they exist; an edit restarts the server in about 0.3 s **(tested)**. Ctrl+C and SIGTERM are forwarded so the app shuts down gracefully.

`fct build` calls `compileProject()` from `@factoria-js/compiler`. It compiles every `.ts` file of the app (not `node_modules`, `tests/`, `storage/` or dot-folders) into `dist/` with `module.stripTypeScriptTypes`, rewrites relative `.ts` import specifiers to `.js`, checks that every relative import exists, and copies `package.json` so `type: module` applies. It also compiles each `.tpl.html` view under `resources/views` into `dist/views/` (skipped with `--no-views`).

The build writes two manifests: `dist/manifest.json` lists each module, the view counts, the static routes it found and the build stats; `dist/views/manifest.json` lists each view and component, which `@factoria-js/template` reads in production. An unchanged file is reused from the content-hash cache in `.factoria/cache`; `--no-cache` ignores it. A project that has a view or import error stops the build with `FCT_E098` or `FCT_E109` and leaves `dist/` as it was. Route conflicts are warnings: they are returned in the build result and do not fail the build.

The generated `.dockerignore` excludes `.factoria`, so the cache never enters the image. The app must use erasable TypeScript only (no `enum`, no parameter properties); a file that cannot be compiled stops the build with `FCT_E098` and the previous `dist/` stays. Nothing from `.env*` or `factoria.config.ts` values is baked in: configuration is read from the environment when the server starts **(tested)**.

Minification is on by default. Each compiled file is transformed on its own by esbuild with `minify`, `keepNames` (so `fn.name` and `constructor.name` survive), `drop: ['debugger']` and no tree shaking; nothing is bundled, so the `dist/` folder layout and file names are unchanged **(tested: exported names and `.name` survive)**. Each file gets a `.js.map` beside it, and the build prints the total size before and after. The map holds the file's `mappings` and the `.ts` path in `sources`, but not the original TypeScript: stack traces still name the `.ts` file and line **(tested: a throw under `node --enable-source-maps` names `app/boom.ts:2`)**, while `dist/` does not carry the app's source. Pass `--sources-content` to embed the original TypeScript in the maps as well. Two flags opt out: `--no-minify` writes the plain compiled output (byte-identical to earlier versions, no maps), and `--no-sourcemap` keeps minified output without maps. Minification is not code protection: minified JavaScript is readable after a beautifier, and `.js.map` files do not contain the original source unless you build with `--sources-content`. esbuild is a dependency of this dev-only `@factoria-js/console` package; an app's production image prunes it, and a broken esbuild install fails the build with `FCT_E098` and the way out. esbuild has an install script that only checks its platform binary, which pnpm refuses by default (`ERR_PNPM_IGNORED_BUILDS`); `fct new` writes `allowBuilds: { esbuild: false }` into the app's `pnpm-workspace.yaml`, and an existing app must add it once **(tested: a clean install with it succeeds and the transform runs)**.

Measured on the starter kits (copies in a temp folder): `examples/api` 1,504 B → 934 B of JavaScript, `examples/web` 8,520 B → 4,715 B, plus the maps. Your app's numbers will differ.

`--docker` also writes a multi-stage `Dockerfile` (`node:26-alpine` or the `--node-image` given, `USER node`, `ENV NODE_ENV=production`, `CMD ["node", "--enable-source-maps", "dist/bin/server.js"]` when the build wrote maps, and `CMD ["node", "dist/bin/server.js"]` with `--no-minify` or `--no-sourcemap`) and a `.dockerignore` (`.env*`, `node_modules`, `.git`, `.github`, `.github`, `coverage`, `dist`, `tests`, `storage`). The runtime stage also copies `resources/`, `public/` and `lang/` when the app has them, creates `storage/` owned by `node`, and the build stage copies `patches/` when it exists. Existing files are never overwritten; a project with its own Dockerfile must copy those folders itself. The image test builds the generated Dockerfile and asserts the container user is not root; it is skipped with the reason when docker or the base image is unavailable, or when `FCT_DOCKER=0`.

`fct build --sea` also builds one executable from `dist/` and the production `node_modules` with Node's `--build-sea` and its virtual file system (Node ≥ 26.9). The binary runs without Node installed, refuses `NODE_OPTIONS`, cannot load native addons, and is ad-hoc signed on macOS; it targets the platform it was built on **(tested: it serves the app with no `node` on `PATH`)**. The V8 code cache is not used, because Node does not support it together with the SEA virtual file system.

`fct start` runs `node dist/bin/server.js` (an argv array, no shell) with `NODE_ENV=production` unless set, adds `--enable-source-maps` when the build wrote `.js.map` files, and forwards SIGTERM and SIGINT so graceful shutdown runs. `--permission` runs it under Node's permission model: read the app directory, use the network, write only to `--allow-write` directories; child processes, workers, addons and WASI stay denied **(tested)**.

`fct upgrade --to <version>` moves every `@factoria-js/*` dependency to a new major and runs the codemods those packages ship (`"factoria": { "codemods": "./codemods/index.js" }` in their `package.json`): only codemods for the majors being crossed run, in order, and a second run is a no-op **(tested on a fixture app)**.

`fct new <name>` creates the **web** kit and `fct new <name> --api` the **api** kit. Add `--queue` to either to get a working queue: `@factoria-js/queue` in `package.json`, `queue({ jobs: [exampleJob] })` in `factoria.config.ts` after `database()`, the queue's tables as the migration `database/migrations/20260101000001_create_queue_tables.ts` (from `queueMigration()`), one example job in `app/jobs/example.ts`, and `bin/worker.ts`, which runs `runWorker(app)` and is started with `pnpm worker`. Without `--queue` no `bin/worker.ts` is written and the project has no queue dependency. Both kits also write `.github/workflows/release.yml` (on a `v*` tag: tests, `fct build --docker --check`, then `docker build` and `docker push` of the image named by the `IMAGE` variable, with `REGISTRY_USER` and `REGISTRY_TOKEN` secrets). The web kit is the api kit plus server-rendered pages (`view()`, `template()`, `security()` with CSRF) and one complete reference feature, `posts`, to copy from: model (`app/models/post.ts`), migration, input schema (`app/validators/post.ts`), resource controller with list, show, create form and submit (`app/controllers/post.ts`), a middleware, views with a layout and a form component, and tests on an in-memory database (`tests/support/app.ts`). Its files are real files in `kits/web/`, so they type-check and run as written. Both kits write a `README.md` with how to run the app, where things go and how to add a feature.

The api kit creates `<name>/` (or `--dir`) with `package.json`, `.npmrc` (`@factoria-js:registry=https://npm.pkg.github.com/`; GitHub Packages needs a token even for a public package, so it goes in `~/.npmrc` or the `FACTORIA_NPM_TOKEN` CI secret, never in the project `.npmrc`), `factoria.config.ts` (`http()`, `database()` on SQLite file `storage/app.db`, `orm()`, `health()`, and a commented `@factoria-js/auth` OIDC section), `bin/server.ts`, `app/routes.ts` with `GET /ping`, `tests/ping.test.ts`, a CI workflow (`.github/workflows/ci.yml` running `pnpm typecheck`, `pnpm fct check`, `pnpm fct env:example --check` and `pnpm test`), `Dockerfile`, `.gitignore`, an `.env.example` with every variable the framework reads (placeholders only), `pnpm-workspace.yaml` (the framework's supply-chain policy: a one-day delay for new third-party releases, `trustPolicy: no-downgrade`, `blockExoticSubdeps`, `engineStrict`, with `@factoria-js/*` excluded from the delay so a new framework release installs at once), and `AGENTS.md` with `CLAUDE.md` and `GEMINI.md` pointing to it (AI coding agents look things up in the package READMEs, then the docs site, then `fct` and `fct mcp`, and read the framework's code last). It also creates the standard folders, each with a `.gitkeep` note: `app/{controllers,middleware,models,policies,jobs,commands,providers}`, `config`, `database/{migrations,seeders}`, `resources/views`, `lang`, `public` and `storage`. [`examples/api`](https://github.com/andikamc/factoria/blob/main/examples/api) in this repository is that output. An existing directory stops with `FCT_E099`. The generated test passes, the project type-checks and its server answers `/ping` and `/health/ready` without manual edits **(tested)**.

`fct hooks:install` writes an executable POSIX `sh` pre-commit hook to `.githooks/pre-commit` that runs the project's `typecheck`, `lint` (when defined in `package.json`) and `test` scripts for staged changes, and sets `git config core.hooksPath .githooks` when run at a git repository root. It refuses to overwrite an existing hook with `FCT_E099` unless `--force` is passed **(tested)**.

`fct env:example` renders `.env.example` from `defineEnv()` in `factoria.config.ts` (never writing secret values), or checks that every declared key is present with `--check`. Pass `--include-core` to also include `@factoria-js/core`'s variables (`APP_ENV`, `APP_DEBUG`, `APP_KEY`, `APP_PREVIOUS_KEYS`) under a `# ── App ──` header **(tested)**.

`fct repl` boots the app and opens a REPL with `app`, `container` and `db` (when `@factoria-js/database` is installed); top-level `await` works, and `.exit` shuts the app down **(tested with a model query on SQLite)**.

The generators `make:controller <Name>`, `make:middleware <name>`, `make:command <name:part>` and `make:provider <Name>` write `app/controllers|middleware|commands|providers/<slug>.ts` and a matching test in `tests/`; `make:test <name>` writes `tests/<name>.test.ts`. They write relative to the project root (the folder of `factoria.config.ts`), refuse names that are not safe identifiers (`FCT_E061`), and never overwrite: if any target exists nothing is written and the command stops with `FCT_E099`. The generated files type-check with the repo `tsc` and their tests pass **(tested)**.

Global flags include `--help`, `--no-color`, and `--json`. `--json` writes a single JSON document to stdout; for commands that return result data, it uses the command’s result object or array.

```sh
node packages/console/src/bin/fct.ts route:list --json
node packages/console/src/bin/fct.ts config:show app.name --json
```

## 3. Agent-condensed output

The output helper detects common agent environments and removes color, spinners, and table formatting. Agent detection checks these environment variables for a non-empty value:

| Environment variable |
|---|
| `CLAUDECODE` |
| `CLAUDE_CODE` |
| `CURSOR_AGENT` |
| `CODEX_SANDBOX` |
| `GEMINI_CLI` |
| `AIDER` |
| `NEURON_AGENT` |
| `AI_AGENT` |

In agent mode `Output.table()` writes compact `key=value` lines. `TERM=dumb` also triggers agent mode when not in CI and stdout is not a TTY. `NO_COLOR` disables color independently.

### Docs for agents: `fct docs` and `fct agents:install`

`fct docs` searches the framework documentation of the packages installed in the project, so it always describes the version the app runs. It indexes each package's README by section, every export of its declaration files (signature and doc comment), every `FCT_E…` error code and every built-in command, and needs no network.

```sh
npx fct docs "race safe upsert"              # ranked sections, exports, errors (add --package orm, --kind api)
npx fct docs --read "@factoria-js/orm#4-race-safe-upsert-firstorcreate-and-updateorcreate"
npx fct docs --api createConnectionRegistry  # one export's signature and doc comment
npx fct docs "multipart upload" --json       # for agents
```

`fct docs --llms` writes `llms.txt` in the [llmstxt.org](https://llmstxt.org) format: the project name, a summary, the guides and each installed `@factoria-js/*` package as links. `--full` writes the full text instead, with the guides, each package README and the error code table. Both are built from the same index as `fct docs`, in a fixed order with no timestamps, so the file can be committed and diffed. Links are relative to the output file, so `--output` can point anywhere.

```sh
npx fct docs --llms                          # ./llms.txt: links to the guides and packages
npx fct docs --llms --full --output docs/llms-full.txt
```

`fct docs:mcp` serves the same index over MCP on stdio as the tools `docs_search`, `docs_read`, `api_lookup` and `explain_error`. It boots nothing (no `.env`, no database), so it works in every project. With `@factoria-js/mcp` installed, `fct mcp` serves the same tools next to the app's own (loaded from `@factoria-js/console/docs`, so `@factoria-js/mcp` does not depend on the CLI).

Instructions alone do not keep an agent out of `node_modules`, so `fct agents:install` (and `fct new`) also enforce it, for Claude Code, Cursor, Codex and Gemini CLI (`--agents claude,cursor` for a subset). The step-by-step guide, including a manual setup, checks and troubleshooting, is [Set up AI coding agents](https://docs.factoria.id/how-to/ai-agents) (also `npx fct docs "set up ai agents"`).

| File | Effect |
|---|---|
| `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` | Docs first: the table of `fct docs` commands and MCP tools; no step points to compiled code |
| `.agents/factoria-docs-guard.mjs` | One guard for every agent (`--agent claude|codex|cursor|gemini`): refuses file reads, searches and shell reads (`cat`, `rg`, `sed`, `find`, `node -e`, …) of `node_modules/@factoria-js` and the pnpm store; the refusal names the `fct docs` command to run |
| `.claude/settings.json` | Claude Code `PreToolUse` hook, plus `Read` deny rules that hold without the hook |
| `.cursor/hooks.json`, `.cursor/mcp.json` | Cursor `beforeReadFile` and `beforeShellExecution` hooks, and the MCP server |
| `.codex/hooks.json`, `.codex/config.toml` | Codex `PreToolUse` hook (trust it once in `/hooks`), and the MCP server |
| `.gemini/settings.json` | Gemini CLI `BeforeTool` hook, `AGENTS.md` as a context file, and the MCP server |
| `.mcp.json` | Registers `fct docs:mcp` for every other MCP client |

Existing JSON settings are merged, never replaced, and a second run changes nothing. Each denial is appended to `storage/logs/agent-docs-misses.log`: the list of questions the docs should answer next. For a question the docs truly cannot answer, `FACTORIA_ALLOW_SOURCE=1` in the agent's environment turns the guard off for that session.

Limits: agents run project hooks only from a folder or hook the user has trusted (Claude Code's trust dialog, Codex's `/hooks` review, Gemini CLI's Trusted Folders when enabled). An agent without hooks still gets `AGENTS.md` and the MCP tools, which steer but do not block.

The guides on the docs site (getting started, the tutorial, the how-tos) ship in this package under `guides/`, so `fct docs` answers "how do I…" offline too. They are copied from `docs/` by `scripts/sync-guides.ts`, which CI checks.

## 4. Define and extend commands

`defineCommand(name, definition)` creates a command with typed positional arguments and flags. Names use lowercase letters, digits and hyphens, with `:` separators. Register command factories with `createKernel().register()` or expose a plugin command through `extend.command()`.

```ts
import { defineCommand } from '@factoria-js/console'

export const reportCommand = defineCommand('report:daily', {
  description: 'Show the daily report',
  flags: {
    format: { type: 'string', description: 'Output format', default: 'text' },
  },
  run({ flags, output }) {
    output.result({ format: flags.format })
    return 0
  },
})
```

```ts
import { definePlugin } from '@factoria-js/core'
import { defineCommand } from '@factoria-js/console'

const auditPrune = defineCommand('audit:prune', {
  description: 'Prune audit records',
  run({ output }) {
    output.success('Audit records pruned')
    return 0
  },
})

export const auditPlugin = definePlugin({
  name: '@acme/audit',
  boot({ extend }) {
    extend.command(auditPrune)
  },
})
```

### Repair commands: `defineBackfill` and `make:backfill`

`fct make:backfill OrderTotals` writes `app/commands/backfill-order-totals.ts` (the command `backfill:order-totals`) and a test that runs it against SQLite. Both come from `defineBackfill({ name, description, count, scope, apply, chunkSize?, flags? })`:

- **Dry run by default.** It prints how many rows are in scope (`count`), then walks the chunks without writing. Only `--apply` writes. In a dry run, `count` and `scope` run inside a transaction that is always rolled back, so even a write they make by mistake is undone. On PostgreSQL that transaction is also read-only, so such a write fails at once.
- **Chunks by key.** `scope(context, after, size)` returns the keys of the next chunk strictly after `after`, in key order. An empty list ends the run. `apply(context, keys)` repairs that chunk and returns how many rows changed. With a database, each `apply` runs in its own transaction.
- **Progress and resume.** Each finished chunk prints `chunk n: k row(s), done/total, cursor <last key>`. A failed chunk is rolled back, the command exits 1, and it prints the last completed cursor: rerun with `--after <cursor>`.
- **Keep going past a failed chunk.** With `--keep-going` (and `--apply`), a chunk whose `apply` throws is rolled back and skipped, the run continues with the next chunk, and at the end it exits 1, prints each failed range, and lists them under `failed` in `--json` output (`{ first, last, size, error }`). Rerun each failed range with `--from`/`--to` or `--id`. Only `apply` failures are skipped: a throw from `scope` or `count` still stops the run. Without the flag, a failure stops the run as before.
- **Changed count.** `apply` may return a number (rows changed), `{ changed }`, or nothing (every key counts as changed).
- **Standard flags:** `--apply`, `--from`, `--to`, `--limit`, `--id` (repeatable), `--after`, `--chunk-size`, `--keep-going`. The definition's own `flags` are added beside them (and may not reuse these names). Put scope filters such as `scope.ids` into the SQL `where` of both `count` and `scope`, with bound values. Filtering keys in JavaScript after `LIMIT` returns empty chunks and ends the run early. The `make:backfill` template does this.

Rules for the repair itself:

- Select only the key column in `scope` (`select id … where id > ? order by id limit ?`). Never load all ids into memory, and never use `OFFSET`: rows that change while the run goes would shift the pages.
- Write set-based in `apply`: one `update … where id in (…)` per chunk, not one statement per row.
- Keep `apply` idempotent (filter on what is still broken), so a resumed run never repairs a row twice.

<!-- file: backfill.test.ts -->
```ts
import assert from 'node:assert/strict'
import { mkdtempSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createKernel, defineBackfill } from '@factoria-js/console'
import { createDatabaseManager, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'

const fixPrices = defineBackfill({
  name: 'backfill:prices',
  description: 'Set missing prices to 0',
  chunkSize: 2,
  async count({ db }) {
    return Number((await db!.rawQuery<{ n: number }>('select count(*) as n from products where price is null')).rows[0]?.n)
  },
  async scope({ db }, after, size) {
    const { rows } = await db!.rawQuery<{ id: number }>('select id from products where price is null and id > ? order by id limit ?', [after ?? 0, size])
    return rows.map((row) => row.id)
  },
  async apply({ db }, ids) {
    return (await db!.rawQuery(`update products set price = 0 where price is null and id in (${ids.map(() => '?').join(', ')})`, ids)).rowCount
  },
})

test('dry run first, then --apply', async () => {
  const config = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(mkdtempSync(join(tmpdir(), 'prices-')), 'app.db') }) } })
  const db = createDatabaseManager(config)
  await db.rawQuery('create table products (id integer primary key, price integer)')
  await db.rawQuery('insert into products (id, price) values (1, null), (2, 5), (3, null), (4, null)')
  const run = async (...argv: string[]) => {
    let stdout = ''
    const kernel = createKernel({ stdout: { write: (chunk) => void (stdout += chunk) }, stderr: { write: () => undefined }, loadConfig: async () => ({ name: 'shop', plugins: [database(config)] }) })
    kernel.register(fixPrices)
    assert.equal(await kernel.run(['backfill:prices', '--json', ...argv]), 0)
    return JSON.parse(stdout) as Record<string, unknown>
  }
  assert.deepEqual(await run(), { ok: true, dryRun: true, total: 3, processed: 3, changed: 0, chunks: 2, cursor: 4 })
  assert.equal((await run('--apply')).changed, 3)
  await db.close()
})
```

### Destructive commands

A command can declare `destructive: true`, or `destructive: 'production'` for one that is only dangerous there. `db:wipe`, `migrate:fresh` and `migrate:reset` are destructive, and `db:seed` and `migrate:rollback` are destructive in production, even though their packages do not declare it (`DESTRUCTIVE_COMMANDS`). Before such a command runs:

- **At an interactive terminal**, the user types the exact name of the target database. Any other answer, or an empty one, stops it with `FCT_E132` and nothing runs. By default the target is the engine's own database name (`select database()` on MySQL, `current_database()` on PostgreSQL) of `--connection` or the default connection. SQLite has no name, so the connection name is used. `confirmTarget(context)` sets your own.
- **Non-interactive runs** skip the prompt: no TTY on stdin, `CI=true`, or `--no-interaction` / `-n`.
- **With `APP_ENV=production`**, `--force` is required as well, interactive or not. The value is trimmed and lower-cased, and `prod` counts as production.

`model:prune` from `@factoria-js/orm` is intentionally not guarded. It deletes only the rows its configured prune rules match, and it is meant to run unattended from the scheduler, where a prompt or a required `--force` would stop it.

The kernel adds `--force` and `--no-interaction` to a destructive command that does not declare them. The prompt reads `KernelOptions.prompt` (`{ input, output }`, default stdin and stderr), so tests can answer it.

<!-- file: destructive.test.ts -->
```ts
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { createKernel, defineCommand } from '@factoria-js/console'

test('a wrong database name stops the command', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = new PassThrough()
  output.once('data', () => input.write('staging\n'))
  let purged = false
  const kernel = createKernel({ env: { APP_ENV: 'local' }, stdout: { write: () => undefined }, stderr: { write: () => undefined }, prompt: { input, output }, loadConfig: async () => ({ name: 'shop' }) })
  kernel.register(defineCommand('data:purge', {
    description: 'Delete every order',
    destructive: true,
    confirmTarget: () => 'shop_production',
    run() {
      purged = true
    },
  }))
  assert.equal(await kernel.run(['data:purge']), 1)
  assert.equal(purged, false)
})
```

## 5. `fct check` and silencing

`fct check` runs registered system checks. Add `--deploy` to include deployment-only checks. Exclude one or more checks with `--skip <id>`; `FCT_SILENCED_CHECKS` accepts comma-separated IDs and combines with `--skip`.

```sh
node packages/console/src/bin/fct.ts check --skip core.app_key --skip console.internal_imports
FCT_SILENCED_CHECKS=core.app_key,console.internal_imports node packages/console/src/bin/fct.ts check
```

A silenced check is skipped, not marked as passed. The check currently includes plugin type-declaration and internal-import checks alongside checks registered by extensions.

## 6. `make:plugin`

`fct make:plugin <name>` creates a plugin skeleton under `plugins/<slug>` by default. `--dir <directory>` selects another target directory. The generator refuses to overwrite any files already present in the target, and `<name>` must be an npm package name (`audit` or `@acme/audit`). It creates a package manifest configured for restricted publishing, a `definePlugin()` entrypoint, a `node:test` test that installs the plugin with `createTestApp()` from `@factoria-js/testing`, and a README. The generated package’s registry and release setup remain the project owner’s responsibility.

```sh
node packages/console/src/bin/fct.ts make:plugin @acme/audit --dir ./plugins/audit
```

## 7. `fct add` and recipes

`fct add <name>` installs and configures a package from its **recipe**. A recipe is data: imports and plugin entries to add to `factoria.config.ts`, files to create, `.env.example` keys, and next steps. It never runs code in your project.

1. **Plan.** fct finds the recipe and computes every change without writing anything. Built-in recipes cover `http` (`@factoria-js/http`), `validator`, and `testing`. For any other package, fct loads the default export of its `./recipe` subpath.
2. **Show.** It prints the install command and a diff of every file it will change.
3. **Confirm.** It asks `Apply these changes?`. Declining leaves every file unchanged and installs nothing. Without a TTY (CI, pipes, AI agents) the answer is no unless you pass `--yes`.
4. **Install.** It runs the package manager it detected from `packageManager` in `package.json`, then lockfiles, then the user agent, and falls back to npm. Inside this monorepo it runs `pnpm add --workspace`, so internal packages are linked, not fetched. If the install fails (FCT_E065), no file has been changed yet.
5. **Write.** Only after a successful install are the planned files written. fct then prints the next steps.

```sh
node packages/console/src/bin/fct.ts add http --dry-run   # show the plan, change nothing
node packages/console/src/bin/fct.ts add http             # show, ask, then apply
node packages/console/src/bin/fct.ts add http --yes --json
```

fct edits only `export default defineConfig({ … })` or `export default { … }` with a literal `plugins: [ … ]` array (or no `plugins` yet). It skips brackets inside strings and comments, and parses the result with Node's TypeScript stripper before accepting it. A config of any other shape, or a recipe file that already exists with different content, stops the command with FCT_E064 and the change to make by hand. Running `fct add` twice is safe: the second run reports that there is nothing to do.

Package authors ship a recipe with `defineRecipe()`, which validates it when it loads: relative paths inside the project, identifier import names, single-line values. Published packages must ship the recipe as `.js`, because Node does not run TypeScript under `node_modules`.

```ts
// @acme/audit/src/recipe.ts → published as ./recipe (dist/recipe.js)
import { defineRecipe } from '@factoria-js/console'

export default defineRecipe({
  package: '@acme/audit',
  imports: [{ names: ['audit'], from: '@acme/audit' }],
  plugins: ['audit()'],
  files: [{ path: 'config/audit.ts', content: "export default { table: 'audit_logs' }\n" }],
  env: [{ key: 'AUDIT_RETENTION_DAYS', example: '90', comment: 'Days to keep audit entries.' }],
  nextSteps: ['Run `fct plugin:list` to see the audit hooks.'],
})
```

## 8. Programmatic kernel and output

`createKernel({ cwd, env, stdout, stderr, confirm })` returns a `Kernel`; `confirm` replaces the yes/no prompt (tests, GUIs); register commands and call `run(argv)` with arguments excluding the node and script names. It returns an exit code and does not call `process.exit()`. `parseArgv()` parses an argument vector, while `createOutput()` and `detectAgent()` expose the output behavior for integrations.

## 9. Reference

Value exports from `@factoria-js/console`:

| Export | Purpose |
|---|---|
| `defineCommand` | Define a command with typed args and flags. |
| `createKernel` | Create a command kernel. |
| `createOutput` | Create an output helper with JSON and agent modes. |
| `detectAgent` | Detect agent or non-interactive output mode. |
| `parseArgv` | Parse positional args and flags. |
| `findConfigFile` | Find `factoria.config.ts` from a working directory. |
| `loadProject` | Load the project configuration and root directory. |
| `defineRecipe` | Declare and validate a package recipe for `fct add`. |

## Public entry point

`packages/console/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/console` (fct CLI, commands, and kernel).
 */
export type * from './contracts.ts'

export { defineCommand } from './command.ts'
export { defineBackfill } from './backfill.ts'
export type { BackfillContext, BackfillCursor, BackfillDatabase, BackfillDefinition, BackfillScope } from './backfill.ts'
export { DESTRUCTIVE_COMMANDS } from './destructive.ts'
export { createKernel } from './kernel.ts'
export { createOutput, detectAgent } from './output.ts'
export type { CreateOutputOptions, OutputInstance } from './output.ts'
export { parseArgv } from './args.ts'
export type { ParsedArgv } from './args.ts'
export { findConfigFile, loadProject } from './project.ts'
export type { LoadedProject } from './project.ts'
export { defineRecipe } from './recipes/define.ts'
export { upgradeProject } from './upgrade.ts'
export type { Codemod, UpgradeChange, UpgradePlan } from './upgrade.ts'
```
