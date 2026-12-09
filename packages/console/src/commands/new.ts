import { AGENTS, agentFiles } from './agents-install.ts'
import { existsSync, readFileSync, readdirSync, statSync } from '@factoria-js/support/fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { DOCKER_PNPM_VERSION, FACTORIA_REGISTRY, dockerfile, dockerignore } from '../docker.ts'
import { frameworkVersions } from '../framework-versions.ts'
import { writeNewFiles } from '../fs-util.ts'
import { isPackageName } from './make-plugin.ts'

/**
 * `web` (the default): server-rendered pages with a full reference feature (model, migration, controller with
 * validation, views, CSRF, tests) to copy from. `api`: JSON only, the smallest app.
 */
const KITS = ['web', 'api'] as const
type Kit = (typeof KITS)[number]

/** The web kit's own files, kept as real files in `kits/web` so they are type-checked and tested as written. */
const WEB_KIT_DIR = new URL('../../kits/web/', import.meta.url)

/** The web kit's additions to .env.example (after PORT). */
const WEB_ENV = `PORT=3000
# Signs CSRF form tokens. Without it a random key is made per process, so forms break after a restart and
# across instances. 32 random bytes, like APP_KEY.
CSRF_SECRET=
`

/** The web kit's additions to factoria.config.ts. */
const WEB_CONFIG_IMPORTS = `import { security } from '@factoria-js/security'
import { template } from '@factoria-js/template'
import { view } from '@factoria-js/view'
`
const WEB_CONFIG_ORM_NOTE = '    // Models in app/models are found by `fct make:migration --diff`.\n'
const WEB_CONFIG_PLUGINS = `    // Pages: resources/views/<name>.tpl.html, rendered with ctx.view.render('posts.index', data).
    view(),
    template(),
    // The \`csrf\` middleware for routes that change data. Set CSRF_SECRET in production so form tokens
    // survive a restart and work across instances.
    security({ csrf: { secret: process.env.CSRF_SECRET } }),
`

/** Every file under `kits/web`, by its path in the new project. */
function webKitFiles(): Record<string, string> {
  // fileURLToPath, not .pathname: on Windows the pathname is /C:/… and percent-encoded.
  const root = fileURLToPath(WEB_KIT_DIR)
  const files: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).toSorted()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else files[relative(root, path).split('\\').join('/')] = readFileSync(path, 'utf8')
    }
  }
  walk(root)
  return files
}

/** This CLI's own version: the fallback for a package missing from {@link frameworkVersions}. */
const CLI_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version

/**
 * Version range written for one `@factoria-js/*` dependency: the version that package had when this CLI was released,
 * and anything newer in its major. Each package has its own version, so the range is per package. It must be that
 * exact version, not `^<major>.0.0`: a project made by a beta CLI uses what that beta added, and `^1.0.0` never
 * matches a prerelease, so it would install the older stable. `^1.5.0-beta.0` matches every later 1.5.0 beta and
 * then 1.5.0 and newer stables, so the project moves to stable on its own.
 */
function factoriaRange(name: string): string {
  return `^${frameworkVersions()[name] ?? CLI_VERSION}`
}

/**
 * The registry every `@factoria-js/*` release lives on (ADR 0026): GitHub Packages, under the `factoria-js`
 * organization. npmjs is not used. GitHub Packages always needs a token, even for a public package, and the token
 * goes in `~/.npmrc` (pnpm 12 never reads credentials or `${VAR}` from a project `.npmrc`), or in CI in
 * `pnpm_config__auth`.
 */
const MIRROR_REGISTRY = 'https://npm.pkg.github.com/'
const MIRROR_AUTH_KEY = MIRROR_REGISTRY.replace(/^https?:/, '')

/**
 * The generated `.env.example`: every variable the framework reads, with placeholders only. `fct serve`
 * loads `.env` and then `.env.<APP_ENV>`; in production the process environment is the only source.
 */
const ENV_EXAMPLE = `# Copy to .env for local development; .env and .env.* are git-ignored.
# \`fct serve\` loads .env, then .env.<APP_ENV> (e.g. .env.local). Variables already set in the shell win.
# In production nothing reads these files: set real environment variables (or decrypt .env.encrypted).

# ── App ──────────────────────────────────────────────────────────────────────
APP_ENV=local
# Debug pages and error details; defaults to true only when APP_ENV=local.
APP_DEBUG=
# 32 random bytes: node -e "console.log('base64:' + require('node:crypto').randomBytes(32).toString('base64'))"
APP_KEY=base64:REPLACE_WITH_32_RANDOM_BYTES_IN_BASE64=
# Old keys still accepted for decryption while you rotate APP_KEY (comma-separated).
APP_PREVIOUS_KEYS=
PORT=3000

# ── Database (SQLite by default) ─────────────────────────────────────────────
# sqlite (default) | mysql (also MariaDB) | postgres
DB_CONNECTION=sqlite
DB_DATABASE=storage/app.db
# For mysql or postgres, either a URL …
DATABASE_URL=
# … or the parts:
DB_HOST=
DB_PORT=
DB_USERNAME=
DB_PASSWORD=

# ── Optional packages ────────────────────────────────────────────────────────
# Nothing reads these names by itself: pass them to the package options in factoria.config.ts,
# e.g. s3({ accessKeyId: process.env.S3_KEY, … }). They are the names the package READMEs use.
# @factoria-js/auth (OIDC sign-in)
# OIDC_ISSUER=https://login.example.com
# OIDC_CLIENT_ID=
# OIDC_CLIENT_SECRET=
# @factoria-js/mail (SMTP)
# SMTP_HOST=smtp.example.com
# SMTP_PORT=587
# SMTP_USERNAME=
# SMTP_PASSWORD=
# @factoria-js/storage (S3-compatible disk)
# S3_ENDPOINT=https://s3.example.com
# S3_BUCKET=
# S3_REGION=
# S3_KEY=
# S3_SECRET=
# @factoria-js/payment
# MIDTRANS_SERVER_KEY=SB-Mid-server-REPLACE_ME
# XENDIT_SECRET_KEY=
# XENDIT_CALLBACK_TOKEN=
# @factoria-js/env-crypt: key for fct env:encrypt / env:decrypt (never commit it)
# FACTORIA_ENV_KEY=

# ── Installing @factoria-js/* ────────────────────────────────────────────────────
# .npmrc points @factoria-js/* at GitHub Packages, which always asks for a token, even for a public package.
# Create a GitHub token with read:packages, export it as FACTORIA_NPM_TOKEN, and add it to your own ~/.npmrc
# (pnpm ignores credentials in a project .npmrc):
#   ${MIRROR_AUTH_KEY}:_authToken=\${FACTORIA_NPM_TOKEN}
# Set the same value as the repository secret FACTORIA_NPM_TOKEN for CI, and pass it to "docker build"
# as --secret id=FACTORIA_NPM_TOKEN=… .
FACTORIA_NPM_TOKEN=
`

/** The public Factoria docs site; the same guides and package pages as the READMEs, for the released version. */
export const FACTORIA_DOCS_URL = 'https://docs.factoria.id'

/** Folders of a Factoria app, created empty with a note, so the structure is visible from the start. */
const PLACEHOLDER_DIRS: readonly (readonly [string, string])[] = [
  ['app/controllers', 'HTTP controllers (fct make:controller)'],
  ['app/middleware', 'Route middleware (fct make:middleware)'],
  ['app/models', 'ORM models, loaded by @factoria-js/orm (fct make:model)'],
  ['app/policies', 'Authorization policies (@factoria-js/auth definePolicy)'],
  ['app/jobs', 'Queue jobs (@factoria-js/queue defineJob)'],
  ['app/commands', 'Custom fct commands (fct make:command)'],
  ['app/providers', 'Service providers (fct make:provider)'],
  ['config', 'Typed config modules imported by factoria.config.ts'],
  ['database/migrations', 'Migrations run by fct migrate (fct make:migration)'],
  ['database/seeders', 'Seeders run by fct db:seed'],
  ['resources/views', 'Templates for @factoria-js/template (.tpl.html); components/ holds <x-…> components'],
  ['lang', 'Translations for @factoria-js/i18n: <locale>.json'],
  ['public', 'Static files; Vite builds into public/build'],
  ['storage', 'SQLite database, compiled views, uploads and logs; never served, git-ignored contents'],
]

function projectFiles(name: string, kit: Kit, queue: boolean): Record<string, string> {
  const web = kit === 'web'
  const packageJson = {
    name,
    version: '0.0.0',
    private: true,
    type: 'module',
    // pnpm/action-setup in the generated CI reads this; without it the action stops with "No pnpm version is specified".
    // The same version the Dockerfile installs, so CI, the image and a developer's corepack agree.
    packageManager: `pnpm@${DOCKER_PNPM_VERSION}`,
    engines: { node: '>=26.14.0' },
    scripts: {
      dev: 'fct serve --watch',
      test: 'node --no-warnings --test "tests/**/*.test.ts"',
      typecheck: 'tsc -p tsconfig.json',
      build: 'fct build',
      start: 'fct start',
      ...(queue ? { worker: 'node bin/worker.ts' } : {}),
    },
    dependencies: {
      '@factoria-js/core': factoriaRange('@factoria-js/core'),
      '@factoria-js/database': factoriaRange('@factoria-js/database'),
      '@factoria-js/health': factoriaRange('@factoria-js/health'),
      '@factoria-js/http': factoriaRange('@factoria-js/http'),
      '@factoria-js/orm': factoriaRange('@factoria-js/orm'),
      '@factoria-js/support': factoriaRange('@factoria-js/support'),
      ...(queue ? { '@factoria-js/queue': factoriaRange('@factoria-js/queue') } : {}),
      ...(web ? { '@factoria-js/security': factoriaRange('@factoria-js/security'), '@factoria-js/template': factoriaRange('@factoria-js/template') } : {}),
      '@factoria-js/validator': factoriaRange('@factoria-js/validator'),
      ...(web ? { '@factoria-js/view': factoriaRange('@factoria-js/view') } : {}),
    },
    devDependencies: {
      '@factoria-js/console': factoriaRange('@factoria-js/console'),
      '@factoria-js/testing': factoriaRange('@factoria-js/testing'),
      '@types/node': '^26.6.5',
      typescript: '^7.0.2',
    },
  }

  const tsconfig = {
    compilerOptions: {
      target: 'esnext',
      lib: ['esnext'],
      module: 'nodenext',
      moduleResolution: 'nodenext',
      types: ['node'],
      erasableSyntaxOnly: true,
      verbatimModuleSyntax: true,
      allowImportingTsExtensions: true,
      rewriteRelativeImportExtensions: true,
      isolatedModules: true,
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ['**/*.ts'],
    exclude: ['node_modules', 'dist'],
  }

  return {
    'package.json': `${JSON.stringify(packageJson, null, 2)}\n`,
    'tsconfig.json': `${JSON.stringify(tsconfig, null, 2)}\n`,
    // Where @factoria-js/* comes from. No token here: pnpm ignores credentials in a project .npmrc.
    '.npmrc': `# @factoria-js/* comes from GitHub Packages, which needs a token even for a public package: put it in your
# own ~/.npmrc as ${MIRROR_AUTH_KEY}:_authToken=<github-token-with-read:packages>. Never put a token here.
@factoria-js:registry=${FACTORIA_REGISTRY}\n`,
    // pnpm 12 holds back any version younger than one day and, when every version is that young, pins the
    // OLDEST it finds and lists it here. A fresh @factoria-js release would then install an older, possibly
    // broken version. The framework's own releases are trusted; everything else keeps the one-day delay.
    'pnpm-workspace.yaml': `# pnpm settings (pnpm reads them here, not from .npmrc). The same supply-chain policy as the framework.
# Hold every new third-party release back for one day…
minimumReleaseAge: 1440
# …but always take the newest @factoria-js/* release: they come from the project's own registry, and the
# lockfile pins each version with its sha512, so install with --frozen-lockfile in CI and Docker.
minimumReleaseAgeExclude:
  - '@factoria-js/*'
# Refuse a version whose trust level dropped compared to earlier releases.
trustPolicy: no-downgrade
# Transitive dependencies may not come from git or direct tarballs.
blockExoticSubdeps: true
# Dependencies whose engines do not match the running Node are refused.
engineStrict: true
# esbuild (used by fct build) runs from its platform package; its install script only checks that binary.
allowBuilds:
  esbuild: false
`,
    'factoria.config.ts': `import { defineConfig } from '@factoria-js/core'
import { database, sqlite } from '@factoria-js/database'
import { health } from '@factoria-js/health'
import { http } from '@factoria-js/http'
import { orm } from '@factoria-js/orm'
${queue ? "import { queue } from '@factoria-js/queue'\nimport { exampleJob } from './app/jobs/example.ts'\n" : ''}${web ? WEB_CONFIG_IMPORTS : ''}// OIDC sign-in: add \`@factoria-js/auth\` (see its README) and uncomment the auth() entry below.
// import { auth } from '@factoria-js/auth'

// Configuration is read from the environment at run time, never baked into \`fct build\` output.
export default defineConfig({
  name: ${JSON.stringify(name)},
  plugins: [
    http({
      port: Number(process.env.PORT ?? 3000),
      routes: [() => import('./app/routes.ts')],
    }),
    // SQLite is the default engine; set DB_DATABASE to move the file.
    database({
      default: 'main',
      connections: { main: sqlite({ file: process.env.DB_DATABASE ?? 'storage/app.db' }) },
    }),
${queue ? "    // Jobs are stored in the database; the worker is bin/worker.ts (pnpm worker).\n    queue({ jobs: [exampleJob] }),\n" : ''}${web ? WEB_CONFIG_ORM_NOTE : ''}    orm(),
    health(),
${web ? WEB_CONFIG_PLUGINS : ''}    // auth({ /* issuer, clientId, … — see the @factoria-js/auth documentation */ }),
  ],
})
`,
    'bin/server.ts': `import { createApp } from '@factoria-js/core'
import { createHttpServer } from '@factoria-js/http'
import config from '../factoria.config.ts'

const app = createApp(config)
await app.run()
const server = await createHttpServer(app)
const address = await server.listen()
app.logger.info(\`listening on port \${address.port}\`)
// SIGTERM/SIGINT: /health/ready turns 503, in-flight requests finish, then the process exits.
app.handleSignals()
`,
    // The queue worker entry, only with --queue: built like bin/server.ts, and it runs the queue until it is stopped.
    ...(queue
      ? {
          'bin/worker.ts': `import { createApp } from '@factoria-js/core'
import { runWorker } from '@factoria-js/queue'
import config from '../factoria.config.ts'

const app = createApp(config)
await app.run()
// SIGTERM/SIGINT: the job in progress finishes, then the app shuts down and the process exits.
process.exitCode = await runWorker(app)
`,
          'app/jobs/example.ts': `import { defineJob } from '@factoria-js/queue'

// A job: a named handler with a retry policy. Dispatch it from a controller with
// \`await queue.dispatch(exampleJob, { message: 'hello' })\`, where \`queue\` comes from the container.
// The worker (pnpm worker) runs it. It is retried 3 times, with the backoff in ms below, then it
// moves to the failed jobs table (\`fct queue:failed\`). Put the work for the job in the handler.
export const exampleJob = defineJob<{ message: string }>({
  name: 'example',
  retries: 3,
  backoff: [1000, 5000, 30_000],
  handler: (payload) => {
    // The work goes here. Throw an error to make the worker retry the job.
    void payload.message
  },
})
`,
          'database/migrations/20260101000001_create_queue_tables.ts': `import { queueMigration } from '@factoria-js/queue'

// The job and failed-job tables the queue driver uses. Apply with \`pnpm fct migrate\`.
export default queueMigration()
`,
        }
      : {}),
    // The web kit brings its own app/, database/, resources/ and tests/ (a full reference feature).
    ...(web ? webKitFiles() : API_KIT_FILES),
    '.github/workflows/ci.yml': `name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

env:
  # @factoria-js/* comes from GitHub Packages, which needs a token even for a public package. Set the repository
  # secret FACTORIA_NPM_TOKEN (a GitHub token with read:packages). The install step passes it in pnpm_config__auth
  # only when it is set, so a missing secret fails clearly instead of sending an empty token.
  FACTORIA_NPM_TOKEN: \${{ secrets.FACTORIA_NPM_TOKEN }}

jobs:
  checks:
    name: Checks
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0 (version from package.json packageManager)
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: '26'
          cache: pnpm
      - name: Install
        run: |
          if [ -z "$FACTORIA_NPM_TOKEN" ]; then
            echo "FACTORIA_NPM_TOKEN is required: @factoria-js/* installs from GitHub Packages, which needs a token with read:packages. Set the repository secret FACTORIA_NPM_TOKEN." >&2
            exit 1
          fi
          export pnpm_config__auth="{\\"${FACTORIA_REGISTRY}\\":{\\"@factoria-js\\":{\\"authToken\\":\\"\${FACTORIA_NPM_TOKEN}\\"}}}"
          pnpm install --frozen-lockfile
      - run: pnpm typecheck
      - run: pnpm fct check
      - run: pnpm fct env:example --check

  test:
    name: Tests
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: '26'
          cache: pnpm
      - name: Install
        run: |
          if [ -z "$FACTORIA_NPM_TOKEN" ]; then
            echo "FACTORIA_NPM_TOKEN is required: @factoria-js/* installs from GitHub Packages, which needs a token with read:packages. Set the repository secret FACTORIA_NPM_TOKEN." >&2
            exit 1
          fi
          export pnpm_config__auth="{\\"${FACTORIA_REGISTRY}\\":{\\"@factoria-js\\":{\\"authToken\\":\\"\${FACTORIA_NPM_TOKEN}\\"}}}"
          pnpm install --frozen-lockfile
      - run: pnpm test
`,
    // Release: a version tag runs the tests, checks the Docker build, then builds and pushes the image.
    '.github/workflows/release.yml': `# Release: a tag such as v1.2.0 runs the tests, checks the Docker build, then builds and pushes the image.
# Set these once in the repository (Settings → Secrets and variables → Actions):
#   variable IMAGE              the image name with its registry host and no tag, e.g. registry.example.com/team/blog
#   secret   REGISTRY_USER      the account that may push to that registry
#   secret   REGISTRY_TOKEN     that account's token with write access to the package (never write it in this file)
#   secret   FACTORIA_NPM_TOKEN  a GitHub token with read:packages (@factoria-js/* comes from GitHub Packages)
# Only plain docker commands run here: no action beyond the ones ci.yml already uses.

name: Release

on:
  push:
    tags: ['v*']

permissions:
  contents: read

env:
  FACTORIA_NPM_TOKEN: \${{ secrets.FACTORIA_NPM_TOKEN }}

jobs:
  release:
    name: Test, then build and push the image
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0 (version from package.json packageManager)
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: '26'
          cache: pnpm
      - name: Install
        run: |
          if [ -z "$FACTORIA_NPM_TOKEN" ]; then
            echo "FACTORIA_NPM_TOKEN is required: @factoria-js/* installs from GitHub Packages, which needs a token with read:packages." >&2
            exit 1
          fi
          export pnpm_config__auth="{\\"${FACTORIA_REGISTRY}\\":{\\"@factoria-js\\":{\\"authToken\\":\\"\${FACTORIA_NPM_TOKEN}\\"}}}"
          pnpm install --frozen-lockfile
      - run: pnpm test
      - name: Check the Docker build
        run: |
          printf '%s' "$FACTORIA_NPM_TOKEN" > "$RUNNER_TEMP/factoria-npm-token"
          DOCKER_BUILDKIT=1 docker build --secret id=FACTORIA_NPM_TOKEN,src="$RUNNER_TEMP/factoria-npm-token" --tag factoria-build-check .
          rm -f "$RUNNER_TEMP/factoria-npm-token"
      - name: Build and push the image
        env:
          IMAGE: \${{ vars.IMAGE }}
          REGISTRY_USER: \${{ secrets.REGISTRY_USER }}
          REGISTRY_TOKEN: \${{ secrets.REGISTRY_TOKEN }}
        run: |
          # The tag is read from the runner's $GITHUB_REF_NAME and checked before it is used.
          if ! printf '%s' "$GITHUB_REF_NAME" | grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
            echo "The tag \\"$GITHUB_REF_NAME\\" is not a version such as v1.2.0" >&2
            exit 1
          fi
          if ! printf '%s' "$IMAGE" | grep -Eq '^[a-z0-9-]+(\\.[a-z0-9-]+)+(:[0-9]+)?/[a-z0-9._/-]+$'; then
            echo 'The IMAGE variable must look like registry.example.com/team/blog' >&2
            exit 1
          fi
          printf '%s' "$REGISTRY_TOKEN" | docker login "\${IMAGE%%/*}" --username "$REGISTRY_USER" --password-stdin
          # GitHub Packages needs the token during the install step of the image build; a BuildKit secret keeps it
          # out of every layer and out of the final image.
          printf '%s' "$FACTORIA_NPM_TOKEN" > "$RUNNER_TEMP/factoria-npm-token"
          DOCKER_BUILDKIT=1 docker build --secret id=FACTORIA_NPM_TOKEN,src="$RUNNER_TEMP/factoria-npm-token" --tag "$IMAGE:$GITHUB_REF_NAME" .
          rm -f "$RUNNER_TEMP/factoria-npm-token"
          docker push "$IMAGE:$GITHUB_REF_NAME"
`,
    // Every starter registers health(), so the image checks /health/live, and every starter installs @factoria-js/*,
    // which comes from GitHub Packages and needs a token during the build.
    Dockerfile: dockerfile('dist', { healthcheck: true, needsRegistryToken: true, sourceMaps: true }),
    '.dockerignore': dockerignore(),
    '.gitignore': `node_modules
dist
.env
.env.*
!.env.example
storage/*
!storage/.gitkeep
public/build
public/hot
`,
    '.env.example': web ? ENV_EXAMPLE.replace('PORT=3000\n', WEB_ENV) : ENV_EXAMPLE,
    'README.md': readme(name, kit),
    // Agents look here first: docs before framework code. CLAUDE.md and GEMINI.md point to the same file.
    // The agent kit, for every supported agent: the same files `fct agents:install` writes.
    ...Object.fromEntries(agentFiles(AGENTS).map((entry) => [entry.file, entry.json !== undefined ? `${JSON.stringify(entry.json, null, 2)}\n` : (entry.text ?? entry.append!.trimStart())])),
    'CLAUDE.md': 'Read AGENTS.md first: it says where to look up the Factoria framework (docs before code).\n\n@AGENTS.md\n',
    'GEMINI.md': 'Read AGENTS.md first: it says where to look up the Factoria framework (docs before code).\n',
    // Placeholder folders: the layout every Factoria app shares. Each default path below is the one
    // the matching package reads, so adding that package needs no path configuration.
    // A folder the kit already fills needs no placeholder.
    ...Object.fromEntries(
      PLACEHOLDER_DIRS.filter(([dir]) => !Object.keys(web ? webKitFiles() : API_KIT_FILES).some((file) => file.startsWith(`${dir}/`))).map(([dir, note]) => [`${dir}/.gitkeep`, `# ${note}\n`]),
    ),
  }
}

/**
 * The project's README: how to run it, where things go, and where to look the framework up. It holds commands and
 * pointers, not API explanations, so it stays true across framework versions; `fct docs` has the rest.
 */
function readme(name: string, kit: Kit): string {
  const web = kit === 'web'
  return `# ${name}

A [Factoria](${FACTORIA_DOCS_URL}) app${web ? ' with server-rendered pages' : ', a JSON API'}. TypeScript runs directly on Node.js 26: there is no build step in development.

## About this app

<!-- What it does, who uses it, where it runs. -->

## Run it

\`\`\`sh
cp .env.example .env    # then set APP_KEY: the command to make one is in the file
pnpm install
${web ? 'pnpm fct migrate        # creates the tables in storage/app.db (SQLite)\n' : ''}pnpm dev                # http://localhost:3000${web ? ', reloads on change' : '/ping'}
pnpm test
\`\`\`

## Where things go

| Path | What |
|---|---|
| \`app/routes.ts\` | Every route; \`pnpm fct route:list\` prints them |
| \`app/controllers/\` | Request handlers, one controller per resource${web ? ' (`post.ts` is the reference)' : ''} |
| \`app/models/\` | ORM models: the columns are the schema${web ? ' (`post.ts`)' : ''} |
| \`app/validators/\` | Input schemas for forms and JSON bodies${web ? ' (`post.ts`)' : ''} |
| \`app/middleware/\` | Code that runs around routes${web ? ' (`share-layout-data.ts`)' : ''} |
| \`database/migrations/\` | Schema changes only, applied by \`pnpm fct migrate\` |
| \`database/seeders/\` | Rows the app needs (roles, settings, lookups), rerunnable, written by \`pnpm fct db:seed\` |
${web ? '| `resources/views/` | Pages (`.tpl.html`): `layouts/`, `components/`, one folder per resource |\n' : ''}| \`tests/\` | \`node:test\` tests${web ? '; `tests/support/app.ts` boots the app on an in-memory database' : ''} |
| \`factoria.config.ts\` | Plugins and settings, read from the environment |
| \`storage/\` | SQLite file, compiled views, logs: never committed |
${web ? `
## Add a feature like \`posts\`

1. Model: \`pnpm fct make:model Invoice\` writes \`app/models/invoice.ts\`; add its columns there.
2. Migration: \`pnpm fct make:migration create_invoices --diff\` writes it from the model; \`pnpm fct migrate\` applies it.
3. Input: a schema in \`app/validators/\`, like \`post.ts\`.
4. Controller: \`pnpm fct make:controller Invoice\` writes \`app/controllers/invoice.ts\` and its test; shape it like \`post.ts\` and mount it in \`app/routes.ts\`.
5. Views: \`resources/views/invoices/\`, starting from \`@layout('layouts.app')\`.
6. Tests: copy \`tests/posts.test.ts\`; \`testApp()\` gives each test a fresh database.

When the reference feature has served its purpose, delete \`posts\` (model, migration, validator, controller, views, test) and its links in \`app/routes.ts\` and \`layouts/app.tpl.html\`.
` : ''}
## Commands

\`\`\`sh
pnpm fct route:list         # routes, names, middleware
pnpm fct migrate            # run migrations   (migrate:status, migrate:rollback)
pnpm fct make:<thing>       # controller, model, migration, middleware, command, test
pnpm fct check              # system checks    (--deploy before going to production)
pnpm typecheck
\`\`\`

## Look things up

- \`pnpm fct docs "<what you want>"\`: the framework docs for the version installed here, offline.
- \`pnpm fct explain FCT_E070\`: what an error code means and how to fix it.
- ${FACTORIA_DOCS_URL}: guides, how-tos and every package.

AI coding agents are set up to use the same docs (\`AGENTS.md\`); see "Set up AI coding agents" in the docs.

## Deploy

\`\`\`sh
docker build -t ${name.replace(/^@[^/]+\//, '')} .
\`\`\`

The image runs as a non-root user and reports health on \`/health/live\`. Set \`APP_ENV=production\`, \`APP_KEY\`${web ? ', `CSRF_SECRET`' : ''} and the \`DB_*\` variables as real environment variables: \`.env\` files are not read in production.
`
}

/** The api kit: one route and its test. */
const API_KIT_FILES: Readonly<Record<string, string>> = {
    'app/routes.ts': `import { defineRoutes } from '@factoria-js/http'

export default defineRoutes((router) => {
  router.get('/ping', () => 'pong')
})
`,
    'tests/ping.test.ts': `import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import routes from '../app/routes.ts'

describe('GET /ping', () => {
  it('answers 200', async () => {
    await using testApp = await createTestApp({
      plugins: [http()],
      routes: (router) => routes.register(router),
    })
    const response = await testApp.http.get('/ping')
    response.assertStatus(200)
    assert.equal(response.text, 'pong')
  })
})
`,
}

export const newCommand = defineCommand('new', {
  description: 'Create a new Factoria project: --web (default, pages and a reference feature) or --api (JSON only)',
  args: [{ name: 'name', description: 'Project name (an npm package name, e.g. blog or @acme/blog)', required: true }],
  flags: {
    web: { type: 'boolean', description: 'Server-rendered pages with a reference feature to copy from (the default)' },
    api: { type: 'boolean', description: 'A JSON API only, the smallest app' },
    kit: { type: 'string', description: `Same as --web or --api (${KITS.join(', ')})` },
    dir: { type: 'string', description: 'Target directory (default ./<name>)' },
    queue: { type: 'boolean', description: 'Adds the queue: a database-backed job, the worker (bin/worker.ts, run by pnpm worker) and its tables' },
  },
  run({ args, flags, cwd, output }) {
    const name = String(args.name ?? '').trim()
    if (!isPackageName(name)) {
      throw new FactoriaError(
        'FCT_E061',
        `Invalid project name "${name}". Use an npm package name: lowercase letters, digits, "-", "." and "_", optionally scoped as @scope/name.`,
      )
    }
    const chosen = [flags.web === true ? 'web' : undefined, flags.api === true ? 'api' : undefined, typeof flags.kit === 'string' ? flags.kit : undefined].filter((value): value is string => value !== undefined)
    if (new Set(chosen).size > 1) throw new FactoriaError('FCT_E061', `Choose one starter kit, not ${[...new Set(chosen)].join(' and ')}.`)
    const requested = chosen[0] ?? 'web'
    if (!(KITS as readonly string[]).includes(requested)) {
      throw new FactoriaError('FCT_E061', `Unknown kit "${requested}". Available kits: ${KITS.join(', ')}.`)
    }
    const kit = requested as Kit

    const slug = name.includes('/') ? name.split('/').pop()! : name
    const target = typeof flags.dir === 'string' && flags.dir !== '' ? resolve(cwd, flags.dir) : resolve(cwd, slug)
    if (existsSync(target)) {
      throw new FactoriaError('FCT_E099', `"${target}" already exists. Choose another name or --dir, or remove it first.`)
    }

    const queue = flags.queue === true
    const written = writeNewFiles(target, projectFiles(name, kit, queue))
    output.result({ name, kit, dir: target, files: written })
    output.success(`Created ${kit} project ${name} at ${target}`)
    output.line('Next steps:')
    output.line(`  cd ${target}`)
    output.line(kit === 'web' ? '  cp .env.example .env' : '  pnpm install && pnpm test && pnpm dev')
    if (kit === 'web') output.line('  pnpm install && pnpm fct migrate && pnpm test && pnpm dev')
    output.line('README.md explains the layout, the commands and where to look things up.')
    return 0
  },
})
