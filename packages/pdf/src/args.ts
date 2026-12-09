import { accessSync, constants, statSync } from '@factoria-js/support/fs'
import { delimiter, join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'

/** Locations checked for a Chrome or Chromium binary: absolute paths first, then names searched on `PATH`. */
interface Candidates {
  readonly paths: readonly string[]
  readonly names: readonly string[]
}

const CANDIDATES: Partial<Record<NodeJS.Platform, Candidates>> = {
  darwin: {
    paths: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ],
    names: [],
  },
  linux: {
    paths: [],
    names: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
  },
  win32: {
    paths: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ],
    names: [],
  },
}

/** Plain host names only: anything else could inject extra rules into `--host-resolver-rules`. */
const HOST_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/

/** Options for finding the Chrome or Chromium binary. */
export interface ResolveExecutableOptions {
  /** Explicit binary. Takes precedence over `CHROME_PATH` and the common install locations. */
  executablePath?: string
  /** Environment to read `CHROME_PATH` and `PATH` from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Platform whose install locations are checked. Defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Replaces the file check, mainly for tests. */
  isExecutable?: (path: string) => boolean
}

/** Network policy applied to the browser through `--host-resolver-rules`. */
export type NetworkPolicy =
  | { readonly kind: 'open' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'allowlist'; readonly hosts: readonly string[] }

/** Inputs for building the Chrome command-line arguments. */
export interface BuildArgsOptions {
  /** Temporary profile directory, so no user profile is touched. */
  readonly profileDir: string
  /** `false` adds `--no-sandbox`, which is needed when running as root in a container. */
  readonly sandbox: boolean
  /** Which hosts the browser may resolve. */
  readonly network: NetworkPolicy
}

function defaultIsExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function findOnPath(name: string, env: NodeJS.ProcessEnv, isExecutable: (path: string) => boolean): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * Finds the Chrome or Chromium binary to drive. Order: `executablePath`, then `CHROME_PATH`,
 * then the common install locations for the platform.
 *
 * @throws {FactoriaError} `FCT_E159` when no binary is found, or when an explicit path is not executable.
 */
export function resolveExecutable(options: ResolveExecutableOptions = {}): string {
  const env = options.env ?? process.env
  const isExecutable = options.isExecutable ?? defaultIsExecutable
  const explicit = options.executablePath ?? env.CHROME_PATH
  if (explicit !== undefined && explicit !== '') {
    if (!isExecutable(explicit)) {
      throw new FactoriaError('FCT_E159', 'The configured Chrome executable does not exist or is not executable.', {
        meta: { executablePath: explicit },
      })
    }
    return explicit
  }
  const candidates = CANDIDATES[options.platform ?? process.platform]
  for (const path of candidates?.paths ?? []) {
    if (isExecutable(path)) return path
  }
  for (const name of candidates?.names ?? []) {
    const found = findOnPath(name, env, isExecutable)
    if (found !== undefined) return found
  }
  throw new FactoriaError('FCT_E159', 'No Chrome or Chromium executable was found. Install one or set CHROME_PATH.')
}

/**
 * Checks an allowlist of hosts for `url` rendering and returns them lower-cased.
 *
 * @throws {FactoriaError} `FCT_E159` when the list is missing or empty, or an entry is not a plain host name.
 */
export function normalizeAllowedHosts(hosts: readonly string[] | undefined): string[] {
  if (hosts === undefined || hosts.length === 0) {
    throw new FactoriaError('FCT_E159', 'Rendering a URL requires a non-empty allowedHosts list.')
  }
  return hosts.map(host => {
    const normalized = host.trim().toLowerCase()
    if (!HOST_PATTERN.test(normalized)) {
      throw new FactoriaError('FCT_E159', 'allowedHosts entries must be plain host names.', { meta: { host } })
    }
    return normalized
  })
}

function hostResolverRules(network: NetworkPolicy): string | undefined {
  switch (network.kind) {
    case 'open':
      return undefined
    case 'blocked':
      return 'MAP * ~NOTFOUND'
    case 'allowlist':
      return ['MAP * ~NOTFOUND', ...network.hosts.map(host => `EXCLUDE ${host}`)].join(', ')
  }
}

/**
 * Builds the Chrome command-line arguments. The HTML never appears here: it is written to a temporary file.
 */
export function buildArgs(options: BuildArgsOptions): string[] {
  const args = [
    '--headless',
    '--disable-gpu',
    '--disable-extensions',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${options.profileDir}`,
    '--remote-debugging-pipe',
  ]
  if (!options.sandbox) args.push('--no-sandbox')
  const rules = hostResolverRules(options.network)
  if (rules !== undefined) args.push(`--host-resolver-rules=${rules}`)
  return args
}
