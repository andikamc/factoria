import { FactoriaError } from '@factoria-js/core'

/**
 * The registry apps install `@factoria-js/*` from (ADR 0026): GitHub Packages, under the `factoria-js` organization.
 * npmjs is not used. GitHub Packages always asks for a token, even for a public package, so every install path
 * (developer, CI, Docker build) needs a GitHub token with `read:packages`.
 */
export const FACTORIA_REGISTRY = 'https://npm.pkg.github.com/'

/** pnpm version installed in the image and written to a new app's `packageManager`; matches the framework's own. */
export const DOCKER_PNPM_VERSION = '12.16.1'

/**
 * Multi-stage Dockerfile for a built app. The build stage installs dependencies and
 * runs the `build` script, then prunes to production dependencies; the runtime stage copies only
 * `dist` and `node_modules`, plus the `copy` folders, and creates the `writable` folders owned by `node`;
 * it runs as the non-root `node` user and never receives `.env*`
 * (the `.dockerignore` excludes them; configuration comes from the environment at run time).
 *
 * GitHub Packages always needs a token, even for a public package, so `docker build .` needs
 * `--secret id=FACTORIA_NPM_TOKEN`: it reaches only the install step through `pnpm_config__auth` and is never
 * written to a layer or kept in the image.
 */
export function dockerfile(out = 'dist', options: DockerfileOptions = {}): string {
  // Only for an app with @factoria-js/health: a check against a route that does not exist would mark a healthy
  // container unhealthy, and an orchestrator restarts unhealthy containers.
  const healthcheck = options.healthcheck !== true ? '' : HEALTHCHECK
  const nodeImage = options.nodeImage ?? 'node:26-alpine'
  // Source maps are written by a minified build; the flag makes stack traces name the original .ts lines.
  const cmd = options.sourceMaps === true ? `CMD ["node", "--enable-source-maps", "${out}/bin/server.js"]` : `CMD ["node", "${out}/bin/server.js"]`
  if (!NODE_IMAGE.test(nodeImage)) {
    throw new FactoriaError('FCT_E098', `Docker image "${nodeImage}" is not a valid image reference (letters, digits and . _ - : / @ only).`)
  }
  const copy = options.copy ?? []
  const writable = options.writable ?? []
  for (const dir of [...copy, ...writable]) checkPlainPath(dir)
  // Before the install so pnpm can apply patchedDependencies; the patch files are not needed at run time.
  const patches = options.patches === true ? 'COPY patches ./patches\n' : ''
  const copyLines = copy.map((dir) => `COPY --from=build /app/${dir} ./${dir}\n`).join('')
  // One RUN before USER node: the folders are created and owned by root until chown, so this must come first.
  const writableLines = writable.length === 0 ? '' : `RUN mkdir -p ${writable.join(' ')} && chown node:node ${writable.join(' ')}\n`
  // GitHub Packages always asks for a token, even for a public package, so an app that installs `@factoria-js/*`
  // fails its build without the secret, with a message that says how to pass it. An app with no framework package
  // builds from npm alone and needs nothing.
  const installStep = options.needsRegistryToken === true
    ? `# @factoria-js/* comes from GitHub Packages, which needs a token even for a public package. The token exists
# only while this step runs: it is not in any layer and not in the final image.
RUN --mount=type=secret,id=FACTORIA_NPM_TOKEN,env=FACTORIA_NPM_TOKEN \\
    if [ -z "\${FACTORIA_NPM_TOKEN:-}" ]; then \\
      echo "FACTORIA_NPM_TOKEN is required: build with --secret id=FACTORIA_NPM_TOKEN (a GitHub token with read:packages)" >&2; \\
      exit 1; \\
    fi; \\
    export pnpm_config__auth="{\\"${FACTORIA_REGISTRY}\\":{\\"@factoria-js\\":{\\"authToken\\":\\"\${FACTORIA_NPM_TOKEN}\\"}}}"; \\
    if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi`
    : 'RUN if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi'
  return `# syntax=docker/dockerfile:1
# Build: docker build --secret id=FACTORIA_NPM_TOKEN -t my-app .   (the token is required: see the install step)
FROM ${nodeImage} AS build
WORKDIR /app
RUN npm install --global pnpm@${DOCKER_PNPM_VERSION}
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* .npmrc* ./
${patches}${installStep}
COPY . .
RUN pnpm run build
RUN pnpm prune --prod

FROM ${nodeImage} AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/${out} ./${out}
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
${copyLines}${writableLines}USER node
${healthcheck}${cmd}
`
}

/** Options of {@link dockerfile}. */
export interface DockerfileOptions {
  /** Add the HEALTHCHECK on /health/live; only for an app with @factoria-js/health. */
  readonly healthcheck?: boolean
  /**
   * Fail the install step when no `FACTORIA_NPM_TOKEN` build secret is given. Set for an app that installs
   * `@factoria-js/*`, which lives on GitHub Packages and always answers 401 without a token (ADR 0026).
   */
  readonly needsRegistryToken?: boolean
  /** Folders of the project copied into the runtime stage (`resources`, `public`, `lang`), relative to the project root. */
  readonly copy?: readonly string[]
  /** Folders created and owned by `node` in the runtime stage, for what the app writes at run time (`storage`). */
  readonly writable?: readonly string[]
  /** Copy `patches/` into the build stage so pnpm can apply `patchedDependencies`. */
  readonly patches?: boolean
  /** The base image for both stages; defaults to `node:26-alpine`. */
  readonly nodeImage?: string
  /** Start Node with `--enable-source-maps`; set when the build wrote `.js.map` files. Off keeps the Dockerfile unchanged. */
  readonly sourceMaps?: boolean
}

/** A Docker image reference: no quotes, spaces or shell characters, so it is safe in a `FROM` line. */
const NODE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/

/** A folder name a Dockerfile line can carry unquoted: a plain relative path with no `..`, no spaces, no quotes. */
const PLAIN_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/

/** Refuses a folder name that is not a plain relative path, so it cannot break a Dockerfile line. */
function checkPlainPath(dir: string): void {
  if (!PLAIN_PATH.test(dir) || dir.split('/').includes('..')) {
    throw new FactoriaError('FCT_E098', `Docker folder "${dir}" must be a plain relative path (letters, digits, ., _, - and / only; no "..").`)
  }
}

/**
 * Docker marks the container unhealthy when the app stops answering. `/health/live` comes from @factoria-js/health and
 * answers 200 while the process runs, without touching the database. Node's own fetch, as the image has no curl.
 * PORT is the variable the app listens on (the starter's factoria.config.ts reads it).
 */
const HEALTHCHECK = `# Docker marks the container unhealthy when the app stops answering: /health/live (from @factoria-js/health) answers
# 200 while the process runs, without touching the database. Node's fetch, as the image has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
`

/** One `COPY` instruction of a Dockerfile: `from` is the stage or image of `--from=`, `sources` are its paths, `dest` its target. */
export interface DockerfileCopy {
  readonly from?: string
  readonly sources: readonly string[]
  readonly dest: string
}

/**
 * The `COPY` instructions of a Dockerfile, with `--flag=value` options (such as `--chown=`) skipped. A line
 * ending in `\` continues the instruction. Pure; does no I/O.
 */
export function dockerfileCopies(text: string): DockerfileCopy[] {
  const copies: DockerfileCopy[] = []
  const logical = text.replace(/\\\r?\n[ \t]*/g, ' ').split(/\r?\n/)
  for (const line of logical) {
    const match = /^\s*COPY\s+(.*)$/i.exec(line)
    if (match === null) continue
    const words = match[1]!.trim().split(/\s+/)
    let from: string | undefined
    while (words.length > 0 && words[0]!.startsWith('--')) {
      const flag = words.shift()!
      if (flag.startsWith('--from=')) from = flag.slice('--from='.length)
    }
    if (words.length < 2) continue
    const dest = words.pop()!
    copies.push({ ...(from === undefined ? {} : { from }), sources: words, dest })
  }
  return copies
}

/** The folders `dockerfile()` copies into the runtime stage when the project has them. */
const RUNTIME_FOLDERS = ['resources', 'public', 'lang'] as const

/**
 * Problems with a Dockerfile against its project folder, one line each (empty when none): a context `COPY` whose
 * source is missing on disk, and a folder the project has (`resources`, `public`, `lang`) that the runtime stage
 * does not copy. `exists(path)` tells whether a project path exists.
 */
export function dockerfileProblems(text: string, exists: (path: string) => boolean): string[] {
  const problems: string[] = []
  const copies = dockerfileCopies(text)
  // A context COPY has no `--from`: its sources are paths in the project directory. A glob (`pnpm-lock.yaml*`) may
  // match nothing and the project root (`.`) is always there, so only a plain path must exist.
  for (const copy of copies.filter((entry) => entry.from === undefined)) {
    for (const source of copy.sources) {
      if (source === '.' || /[*?[]/.test(source)) continue
      if (source.startsWith('/') || source.includes('..') || !exists(source)) problems.push(`COPY source "${source}" is missing from the project`)
    }
  }
  const start = text.search(/^FROM\s+\S+\s+AS\s+runtime$/im)
  // Without a runtime stage nothing is copied into it, so every folder the project has is reported.
  const runtimeCopies = start === -1 ? [] : dockerfileCopies(text.slice(start))
  for (const folder of RUNTIME_FOLDERS) {
    if (!exists(folder)) continue
    const covered = runtimeCopies.some((copy) => copy.sources.some((source) => source === folder || source === `/app/${folder}` || source === `./${folder}`))
    if (!covered) problems.push(`"${folder}" exists in the project but the runtime stage does not copy it`)
  }
  return problems
}

/**
 * The build context's exclusions. `.env*` keeps secrets out of every layer; the rest keeps the context small and
 * stops local data or CI config from reaching the build. `patches`, `resources`, `public` and `lang` are not listed:
 * the image needs them.
 */
export function dockerignore(): string {
  return `.env*
node_modules
.git
.github
coverage
dist
tests
storage
.factoria
`
}
