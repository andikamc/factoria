<!-- Copied from docs/how-to/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# How to install and update Factoria in an app

`@factoria-js/*` comes from GitHub Packages (`npm.pkg.github.com`). GitHub Packages asks for a token even for a public package, so an install needs a GitHub token with `read:packages` in `~/.npmrc`: `fct new` writes the registry line, and the token never goes in the project `.npmrc`.

## A new app

```sh
fct new my-app && cd my-app     # web kit; add --api for a JSON-only app
pnpm install
```

Add `--queue` for background jobs: the app gets `@factoria-js/queue`, its tables as a migration, an example job and `bin/worker.ts`, which `pnpm worker` runs next to the server.

`fct new` writes everything pnpm needs:

- `.npmrc` points `@factoria-js/*` at the registry. Never put a token in it: pnpm ignores credentials in a project `.npmrc`.
- `pnpm-workspace.yaml` keeps pnpm's one-day delay for new third-party releases (`minimumReleaseAge: 1440`) but excludes `@factoria-js/*`, so a fresh framework release installs at once.

## Update to the latest release

```sh
pnpm update "@factoria-js/*" --latest
```

Every `@factoria-js/*` package shares one version, so `pnpm update "@factoria-js/*" --latest` moves them all together and no package is left behind ([ADR 0017](https://docs.factoria.id/adr/0017-lockstep-package-versions)). `fct doctor` warns when an installed package's `@factoria-js/*` peer is out of the range it needs.

## "Already up to date" but an old version stays installed

Open `pnpm-workspace.yaml`. If it lists exact versions such as:

```yaml
minimumReleaseAgeExclude:
  - '@factoria-js/console@1.0.0'
  - '@factoria-js/core@1.0.0'
```

pnpm wrote them itself: the project was created before the scope-wide exclusion existed, and every `@factoria-js/*` version was younger than one day at install time, so pnpm pinned the oldest one it found. Replace the list with the scope:

```yaml
minimumReleaseAge: 1440
minimumReleaseAgeExclude:
  - '@factoria-js/*'
```

then run `pnpm update "@factoria-js/*" --latest` again.

## `fct` fails with `Cannot find module …/dist/bin/fct.js`

That message means the installed `@factoria-js/console` has no `dist/bin/fct.js`, which happens when the package directory is incomplete: a store left behind by an interrupted `pnpm install`, or a `node_modules` copied between machines. `1.0.0` and `1.0.1` both ship that file and both declare it as the `fct` binary, so the package itself is not the cause. Remove `node_modules` and reinstall, then run `pnpm update "@factoria-js/*" --latest`.

## Is it really from the registry?

`pnpm-lock.yaml` records where each package came from, with its `sha512` integrity:

```yaml
'@factoria-js/core@1.0.1':
  resolution: {integrity: sha512-…, tarball: https://npm.pkg.github.com/…}
```

The path in an error such as `node_modules/.pnpm/@factoria-js+console@…/node_modules/@factoria-js/console` is the copy pnpm downloaded into the app's own `node_modules`, not a link to a local checkout of the framework. To start clean: delete `node_modules` and `pnpm-lock.yaml`, then `pnpm install`.

## AI coding agents

`fct new` writes `AGENTS.md` (and `CLAUDE.md` and `GEMINI.md`, which point to it). It tells an agent to look things up in this order and to stop at the first step that answers:

1. the package README in `node_modules/@factoria-js/<package>/README.md` (offline, the installed version);
2. the docs site, `https://docs.factoria.id` (guides, how-tos, package pages, `/api/<package>`);
3. the app itself: `npx fct explain <code>`, `fct route:list`, `fct config:show`, and `fct docs:mcp` for an MCP client;
4. only then the framework's code, type declarations (`dist/*.d.ts`) before the compiled `.js`.

For an app created without the agent setup, run `npx fct agents:install`, which writes `AGENTS.md` and the agent setup (see the AI agents guide).

## In Docker and CI

A token is always needed, because GitHub Packages answers 401 without one even for a public package. The generated `Dockerfile` copies `.npmrc` and `pnpm-workspace.yaml` and runs `pnpm install` with a build secret:

```sh
printf '%s' "$FACTORIA_NPM_TOKEN" > token.txt
DOCKER_BUILDKIT=1 docker build --secret id=FACTORIA_NPM_TOKEN,src=token.txt .
rm token.txt
```

The secret reaches only the install step: it is in no layer and not in the final image, and the build stops with an explanatory message when it is missing. In CI, the generated workflows read the same value from the repository secret `FACTORIA_NPM_TOKEN` and fail early when it is unset.

The starter's `.github/workflows/ci.yml` runs `pnpm typecheck`, `pnpm fct check`, `pnpm fct env:example --check` and `pnpm test`.

## Pre-commit git hooks

Install the repository's pre-commit hook with:

```sh
pnpm fct hooks:install        # pass --force to replace an existing .githooks/pre-commit
```

This writes an executable POSIX `sh` script at `.githooks/pre-commit` that inspects staged changes and runs the project's `typecheck`, `lint` (when defined in `package.json`) and `test` scripts, and sets `git config core.hooksPath .githooks` when run at the root of a git repository. It refuses to overwrite an existing hook without `--force` (`FCT_E099`).

## Keeping `.env.example` in sync

Generate or verify `.env.example` from `defineEnv()` in `factoria.config.ts`:

```sh
pnpm fct env:example --include-core          # also write APP_ENV, APP_DEBUG, APP_KEY, APP_PREVIOUS_KEYS under # ── App ──
pnpm fct env:example --include-core --check  # exit 1 when any declared key is missing
```

Secret rules (`Env.secret()`, `APP_KEY`, `APP_PREVIOUS_KEYS`) are always written without values. Pass `--force` to overwrite an existing `.env.example`, or `--stdout` to preview it.
