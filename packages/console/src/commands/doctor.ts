import { existsSync, readdirSync, readFileSync } from '@factoria-js/support/fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { satisfiesRange } from '@factoria-js/core'
import { defineCommand } from '../command.ts'
import { findConfigFile } from '../project.ts'
import type { Output } from '../contracts.ts'

/** Minimum Node version the framework runs on (`engines.node` in every package). */
export const MIN_NODE = '26.14.0'
const FACTORIA_SCOPE = '@factoria-js/'

export interface DoctorFinding {
  readonly id: string
  /** `pass`, `warn` or `fail`; a `fail` makes `fct doctor` exit 1. */
  readonly status: 'pass' | 'warn' | 'fail'
  readonly title: string
  readonly message?: string
  /** What to do about it. */
  readonly hint?: string
}

const parseVersion = (value: string): readonly number[] => value.split('.').map((part) => Number.parseInt(part, 10) || 0)

/** `a` < `b`, comparing major.minor.patch only. */
export function versionBelow(a: string, b: string): boolean {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let index = 0; index < 3; index++) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l !== r) return l < r
  }
  return false
}

/** Every `@factoria-js/*` version in a manifest, both dependencies and devDependencies. */
export function factoriaVersions(manifest: Record<string, unknown>): readonly string[] {
  const all = { ...(manifest.dependencies as Record<string, string> | undefined), ...(manifest.devDependencies as Record<string, string> | undefined) }
  return Object.entries(all ?? {})
    .filter(([name]) => name.startsWith(FACTORIA_SCOPE))
    .map(([, version]) => version.replace(/^[\^~]/, ''))
    .filter((version) => /^\d+\.\d+\.\d+/.test(version))
}

/**
 * Installed `@factoria-js/*` packages whose `@factoria-js/*` peer is installed at a version outside the range they declare,
 * read from `node_modules`. Each package has its own version, so different versions are normal; what breaks an app
 * is a package running against a peer older or newer than the one it was released for.
 */
export function peerMismatches(root: string): readonly string[] {
  const scope = join(root, 'node_modules', '@factoria-js')
  if (!existsSync(scope)) return []
  const installed = new Map<string, { version: string; peers: Record<string, string> }>()
  for (const dir of readdirSync(scope)) {
    const text = readIfExists(join(scope, dir, 'package.json'))
    if (text === undefined) continue
    try {
      const manifest = JSON.parse(text) as { name?: string; version?: string; peerDependencies?: Record<string, string> }
      if (manifest.name !== undefined && manifest.version !== undefined) installed.set(manifest.name, { version: manifest.version, peers: manifest.peerDependencies ?? {} })
    } catch {
      // A broken manifest is not this check's finding.
    }
  }
  const problems: string[] = []
  for (const [name, { peers }] of installed) {
    for (const [peer, range] of Object.entries(peers)) {
      const found = installed.get(peer)
      // A workspace: range only appears in an unpublished checkout; pnpm rewrites it on publish.
      if (!peer.startsWith(FACTORIA_SCOPE) || found === undefined || range.startsWith('workspace:')) continue
      if (satisfiesRange(found.version, range) === false) problems.push(`${name} needs ${peer} ${range}, installed ${found.version}`)
    }
  }
  return problems.toSorted()
}

/** Keys a project's `.env.example` promises, read as `KEY=` lines (comments and blanks skipped). */
export function envExampleKeys(text: string): readonly string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && line.includes('='))
    .map((line) => line.slice(0, line.indexOf('=')).trim())
    .filter((key) => key !== '')
}

/** Keys actually set in a `.env` file, with an empty value counted as missing. */
export function envKeysSet(text: string): ReadonlySet<string> {
  const keys = new Set<string>()
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    const value = trimmed.slice(at + 1).trim()
    if (value !== '' && value !== '""' && value !== "''") keys.add(trimmed.slice(0, at).trim())
  }
  return keys
}

const readIfExists = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, 'utf8') : undefined)

function docker(args: readonly string[]): string | undefined {
  const result = spawnSync('docker', [...args], { encoding: 'utf8', timeout: 5_000 })
  return result.status === 0 ? result.stdout : undefined
}

const lines = (output: string | undefined): number => (output ?? '').split('\n').filter((line) => line.trim() !== '').length

/** Engine containers and volumes left behind by test runs: the 1.2.0 disk-full CI failure. */
function leftoverDocker(): { volumes: number; containers: number } | undefined {
  if (docker(['version', '--format', '{{.Server.Version}}']) === undefined) return undefined
  return { volumes: lines(docker(['volume', 'ls', '--quiet'])), containers: lines(docker(['ps', '--all', '--quiet', '--filter', 'ancestor=mysql:8.4'])) }
}

export interface DoctorOptions {
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly nodeVersion?: string
  readonly packageManager?: string
  /** Runs `docker volume ls` and `docker ps`; off in tests. */
  readonly docker?: boolean
}

/** Every finding, in report order. Nothing here boots the app: `fct doctor` must work on a broken project. */
export function diagnose(options: DoctorOptions): readonly DoctorFinding[] {
  const findings: DoctorFinding[] = []
  const nodeVersion = options.nodeVersion ?? process.version.replace(/^v/, '')
  findings.push(
    versionBelow(nodeVersion, MIN_NODE)
      ? { id: 'node', status: 'fail', title: 'Node.js version', message: `Node ${nodeVersion} is older than ${MIN_NODE}.`, hint: 'Install Node 26.14 or newer (see .node-version).' }
      : { id: 'node', status: 'pass', title: 'Node.js version', message: `Node ${nodeVersion} (needs ${MIN_NODE} or newer).` },
  )

  const config = findConfigFile(options.cwd)
  findings.push(
    config === undefined
      ? { id: 'config', status: 'fail', title: 'Project config', message: 'factoria.config.ts was not found in this directory or its parents.', hint: 'Run the command inside the project, or create factoria.config.ts with `fct new`.' }
      : { id: 'config', status: 'pass', title: 'Project config', message: config },
  )
  const root = config === undefined ? resolve(options.cwd) : resolve(config, '..')

  const manifestText = readIfExists(join(root, 'package.json'))
  let manifest: Record<string, unknown> | undefined
  if (manifestText === undefined) {
    findings.push({ id: 'package', status: 'fail', title: 'package.json', message: 'package.json is missing.', hint: 'The project root needs a package.json.' })
  } else {
    try {
      manifest = JSON.parse(manifestText) as Record<string, unknown>
      findings.push({ id: 'package', status: 'pass', title: 'package.json', message: `${String(manifest.name ?? '(unnamed)')}${typeof manifest.version === 'string' ? ` ${manifest.version}` : ''}` })
    } catch (error) {
      findings.push({ id: 'package', status: 'fail', title: 'package.json', message: `package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}` })
    }
  }

  const versions = manifest === undefined ? [] : factoriaVersions(manifest)
  const mismatches = peerMismatches(root)
  findings.push(
    versions.length === 0
      ? { id: 'factoria-versions', status: 'warn', title: 'Framework versions', message: 'No @factoria-js/* dependency found.', hint: 'Install the framework: pnpm add @factoria-js/core @factoria-js/http' }
      : mismatches.length === 0
        ? { id: 'factoria-versions', status: 'pass', title: 'Framework versions', message: `${versions.length} @factoria-js/* package${versions.length === 1 ? '' : 's'}; every installed one meets the peer ranges of the others.` }
        : { id: 'factoria-versions', status: 'warn', title: 'Framework versions', message: `Peer ranges not met: ${mismatches.join('; ')}.`, hint: 'Each package has its own version, but its @factoria-js/* peers must be in range: run `pnpm update "@factoria-js/*"`, or `fct upgrade` for a new major.' },
  )

  const lockfiles = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'].filter((name) => existsSync(join(root, name)))
  findings.push(
    lockfiles.length === 0
      ? { id: 'lockfile', status: 'warn', title: 'Lockfile', message: 'No lockfile: installs are not reproducible.', hint: 'Commit a lockfile, and use the package manager in packageManager.' }
      : lockfiles.length > 1
        ? { id: 'lockfile', status: 'warn', title: 'Lockfile', message: `More than one lockfile: ${lockfiles.join(', ')}.`, hint: 'Keep only the one your package manager writes.' }
        : { id: 'lockfile', status: 'pass', title: 'Lockfile', message: lockfiles[0]! },
  )

  const example = readIfExists(join(root, '.env.example'))
  const env = readIfExists(join(root, '.env'))
  if (example === undefined) {
    findings.push({ id: 'env', status: 'warn', title: 'Environment file', message: '.env.example is missing.', hint: 'It lists every variable the app reads; keep it next to .env.' })
  } else if (env === undefined) {
    findings.push({ id: 'env', status: 'fail', title: 'Environment file', message: '.env.example exists but .env does not.', hint: 'Copy .env.example to .env and fill in the values.' })
  } else {
    const set = envKeysSet(env)
    const missing = envExampleKeys(example).filter((key) => !set.has(key))
    findings.push(
      missing.length === 0
        ? { id: 'env', status: 'pass', title: 'Environment file', message: `Every key in .env.example is set (${set.size} keys).` }
        : { id: 'env', status: 'warn', title: 'Environment file', message: `${missing.length} key(s) from .env.example are missing or empty: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}.`, hint: 'A missing key fails at boot with FCT_E002; run `fct env:check` for the full list.' },
    )
  }

  const production = options.env.APP_ENV === 'production'
  const key = options.env.APP_KEY
  findings.push(
    production && (key === undefined || key === '')
      ? { id: 'app-key', status: 'fail', title: 'APP_KEY', message: 'APP_KEY is empty in production.', hint: 'Generate one with `fct key:generate`; sessions and encrypted values need it.' }
      : { id: 'app-key', status: 'pass', title: 'APP_KEY', message: key === undefined || key === '' ? 'Not set (fine outside production).' : 'Set.' },
  )

  findings.push(
    production && options.env.APP_DEBUG === 'true'
      ? { id: 'debug', status: 'fail', title: 'Debug mode', message: 'APP_DEBUG=true in production.', hint: 'Turn it off: error pages would show stack traces and environment values.' }
      : { id: 'debug', status: 'pass', title: 'Debug mode', message: production ? 'Off in production.' : 'Allowed outside production.' },
  )

  if (options.docker === true) {
    const leftover = leftoverDocker()
    if (leftover === undefined) {
      findings.push({ id: 'docker', status: 'warn', title: 'Docker', message: 'docker is not available, so the engine test suites cannot run.', hint: 'Install Docker, or set FCT_REQUIRE_DOCKER=0 to skip those suites in CI.' })
    } else if (leftover.volumes > 50) {
      findings.push({ id: 'docker', status: 'warn', title: 'Docker', message: `${leftover.volumes} volumes and ${leftover.containers} containers are left on this machine.`, hint: 'Test helpers should remove containers with -v; a full Docker disk cancels every engine suite.' })
    } else {
      findings.push({ id: 'docker', status: 'pass', title: 'Docker', message: `${leftover.volumes} volumes, ${leftover.containers} engine containers.` })
    }
  }

  const home = homedir()
  const cache = join(home, '.cache', 'factoria')
  findings.push(
    existsSync(cache)
      ? { id: 'cache', status: 'pass', title: 'Cache directory', message: cache }
      : { id: 'cache', status: 'pass', title: 'Cache directory', message: 'Not created yet (made on first use).' },
  )

  return findings
}

function report(findings: readonly DoctorFinding[], output: Output): number {
  let failures = 0
  for (const finding of findings) {
    const detail = finding.message === undefined ? '' : `: ${finding.message}`
    if (finding.status === 'pass') output.success(`${finding.title}${detail}`)
    else if (finding.status === 'warn') output.warn(`${finding.title}${detail}${finding.hint === undefined ? '' : ` — ${finding.hint}`}`)
    else {
      failures++
      output.error(`[FAIL] ${finding.title}${detail}${finding.hint === undefined ? '' : ` — ${finding.hint}`}`)
    }
  }
  return failures
}

export const doctorCommand = defineCommand('doctor', {
  description: 'Check the project: Node version, framework versions, lockfile, .env keys, APP_KEY, debug mode and Docker leftovers',
  flags: {
    docker: { type: 'boolean', description: 'Also check Docker and leftover engine volumes/containers' },
    json: { type: 'boolean', description: 'Print the findings as JSON' },
  },
  run({ cwd, env, output, flags }) {
    const findings = diagnose({ cwd, env, docker: flags.docker === true })
    if (flags.json === true) {
      output.result({ ok: !findings.some((finding) => finding.status === 'fail'), findings })
      return findings.some((finding) => finding.status === 'fail') ? 1 : 0
    }
    output.line()
    const failures = report(findings, output)
    output.line()
    const warnings = findings.filter((finding) => finding.status === 'warn').length
    if (failures === 0) output.success(`No problems found${warnings === 0 ? '' : ` (${warnings} warning${warnings === 1 ? '' : 's'})`}.`)
    else output.error(`${failures} problem${failures === 1 ? '' : 's'} must be fixed${warnings === 0 ? '' : ` (${warnings} warning${warnings === 1 ? '' : 's'})`}.`)
    return failures === 0 ? 0 : 1
  },
})
