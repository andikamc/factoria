# 10. CLI `fct`

| Command | Purpose |
|---|---|
| `fct new <app> [--api] [--queue]` | Create a project from a starter kit: `web` (default) or `api` (`--api`, same as `--kit=api`); `--queue` adds a database-backed queue and worker. Starter CI runs `fct check` and `env:example --check` |
| `fct hooks:install [--force]` | Write and configure the repository's `.githooks/pre-commit` hook |
| `fct serve [--watch]` | Dev server; `--watch` restarts on file changes |
| `fct add <name>` | Install and configure an integration from its recipe (built in: `http`, `validator`, `testing`) |
| `fct make:controller\|middleware\|command\|provider\|plugin\|test`; `make:model\|migration` (from `@factoria-js/orm`) | Generators |
| `fct make:auth` | Password sign-in and reset forms, routes and a users migration (from `@factoria-js/auth`) |
| `fct migrate`, `migrate:rollback`, `migrate:status`, `db:seed`, `db:wipe`, `db:import-laravel` | Database (from `@factoria-js/database`) |
| `fct route:list`, `route:types`, `config:show`, `env:check`, `plugin:list`, `about`, `model:show` | Inspection |
| `fct check [--deploy]` | System checks (see [§14.3](14-lessons-from-other-frameworks.md#143-operations)) |
| `fct explain <code>` | Explain an `FCT_E*` or `FCT_DEP*` code |
| `fct auth:token:create\|revoke\|prune` | Create, revoke, or prune tokens when the auth plugin configures token management |
| `fct env:example [--include-core] [--check]` | Write or check `.env.example`; `--include-core` adds core `APP_*` variables |
| `fct env:encrypt`, `fct env:decrypt` | Encrypt or decrypt `.env` files, optionally `--readable` |
| `fct queue:work`, `queue:failed`, `queue:retry`, `schedule:run`, `schedule:list`, `model:prune` | Workers and jobs |
| `fct repl` | REPL with a booted container (like `tinker`) |
| `fct build [--docker] [--sea] [--no-minify] [--no-sourcemap] [--sources-content] [--no-cache] [--no-views]` | Production build through `@factoria-js/compiler`; config is not baked in and is read from env at runtime. `--no-cache` ignores `.factoria/cache`, `--no-views` skips `dist/views/`. Each file is minified by esbuild by default (per-file transform, `keepNames`, `.js.map` beside each file; the folder layout is unchanged); `--no-minify` writes the plain output and `--no-sourcemap` keeps minified output without maps; the maps omit the original TypeScript unless `--sources-content` is given (amendment 2026-12-07 to the source-map default). `--docker` writes a multi-stage Dockerfile with a non-root user, starting Node with `--enable-source-maps` when maps exist; `--sea` builds a single executable (no V8 code cache: Node does not support it with the SEA virtual file system) |
| `fct start [--permission]` | Run the build; `--permission` enables Node's permission model with only the needed file and network grants |
| `fct generate:client`, `fct generate:openapi [--html] [--check]`, `openapi:diff` | Typed API client, OpenAPI document or HTML reference, output check, breaking-change check |
| `fct search:import`, `fct search:flush` | Rebuild or clear a search index |
| `fct inspector:prune` | Delete inspector data older than the retention limit |
| `fct upgrade --to <version>` | Run upgrade codemods shipped by each package |
| `fct mcp` | Read-only MCP server for AI coding agents |

Commands marked "from `@factoria-js/…`" appear once that package's plugin is registered. Custom commands use `defineCommand('report:daily', { … })` and can be exposed by packages. Every command takes `--json` for machine-readable output. When the CLI detects it is run by an AI agent (`CLAUDECODE`, `CURSOR_AGENT`, `CODEX_SANDBOX`, `GEMINI_CLI`, … set), output is condensed: no color, no spinners, tables as `key=value` lines (AdonisJS v7 pattern).
