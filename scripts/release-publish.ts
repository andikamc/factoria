import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { channelOf, workspacePackages, type Channel } from './release-channel.ts'

/** The primary registry: packages live on GitHub Packages under the `factoria-js` organization (ADR 0026). */
const DEFAULT_REGISTRY = 'https://npm.pkg.github.com/'
const ROOT = resolve(import.meta.dirname, '..')

type Package = ReturnType<typeof workspacePackages>[number]
export type ReleaseTarget = Pick<Package, 'name' | 'version'> & { readonly channel: Channel }
export type ReleasePackage = Package & { readonly channel: Channel }
export type FetchImpl = typeof fetch
export type GitRunner = (args: readonly string[], cwd: string) => string
export type CommandRunner = (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) => void

interface RegistryOptions {
  readonly registry: string
  readonly token?: string
  readonly fetchImpl?: FetchImpl
}

interface VerifyOptions extends RegistryOptions {
  readonly attempts?: number
  readonly delayMs?: number
}

export interface RunReleaseOptions extends RegistryOptions {
  readonly cwd?: string
  readonly packages?: readonly Package[]
  readonly dryRun?: boolean
  readonly summaryFile?: string
  readonly runCommand?: CommandRunner
  readonly execGit?: GitRunner
  /** Publish and verify only, without tagging: a re-run that fills in a package the registry rejected earlier. */
  readonly skipTags?: boolean
}

function normalizedRegistry(registry: string): string {
  return registry.endsWith('/') ? registry : `${registry}/`
}

function packageUrl(registry: string, name: string): string {
  return `${normalizedRegistry(registry)}${name.replace('/', '%2f')}`
}

function safeMessage(error: unknown, token?: string): string {
  let message = error instanceof Error ? error.message : String(error)
  const secrets = [token, process.env.NPM_TOKEN, process.env.REGISTRY_TOKEN, process.env.GH_PACKAGES_TOKEN].filter((value): value is string => value !== undefined && value.length > 0)
  for (const secret of new Set(secrets)) message = message.replaceAll(secret, '[REDACTED]')
  return message
}

function sanitizedError(error: unknown, token?: string, prefix = ''): Error {
  const message = `${prefix}${safeMessage(error, token)}`
  const cause = new Error(safeMessage(error, token))
  return error instanceof Error ? new Error(message, { cause }) : cause
}

function writeSummary(summaryFile: string | undefined, packages: readonly ReleasePackage[], dryRun: boolean, token?: string): void {
  if (summaryFile === undefined) return
  const rows = packages.map((pkg) => `| ${pkg.name} | ${pkg.version} | ${pkg.channel} | ${dryRun ? 'Dry run' : 'Published'} |`).join('\n')
  const summary = safeMessage(`## Release ${dryRun ? 'rehearsal' : 'results'}\n\n| Package | Version | Channel | Status |\n|---|---|---|---|\n${rows || '| — | — | — | No unpublished packages |'}\n\n`, token)
  appendFileSync(summaryFile, summary)
}

export async function findUnpublished(packages: readonly Package[], options: RegistryOptions): Promise<ReleasePackage[]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`
  const unpublished: ReleasePackage[] = []

  for (const pkg of packages) {
    let response: Response
    try {
      response = await fetchImpl(packageUrl(options.registry, pkg.name), { headers })
    } catch (error) {
      throw sanitizedError(error, options.token, `Could not check registry status for ${pkg.name}: `)
    }
    if (response.status === 404) {
      unpublished.push({ ...pkg, channel: channelOf(pkg.version) })
      continue
    }
    if (response.status !== 200) throw new Error(`Registry check for ${pkg.name} failed with HTTP ${response.status}.`)

    let data: { versions?: Record<string, unknown> }
    try {
      data = await response.json() as typeof data
    } catch (error) {
      throw sanitizedError(error, options.token, `Registry response for ${pkg.name} was invalid: `)
    }
    if (data.versions?.[pkg.version] === undefined) unpublished.push({ ...pkg, channel: channelOf(pkg.version) })
  }
  return unpublished.toSorted((left, right) => left.name.localeCompare(right.name))
}

export async function verifyPublished(targets: readonly ReleaseTarget[], options: VerifyOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch
  const attempts = options.attempts ?? 5
  const delayMs = options.delayMs ?? 2000
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`

  for (const target of targets) {
    let verified = false
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await fetchImpl(packageUrl(options.registry, target.name), { headers })
        if (response.status === 200) {
          const data = await response.json() as { versions?: Record<string, unknown>; 'dist-tags'?: Record<string, string> }
          if (data.versions?.[target.version] !== undefined && data['dist-tags']?.[target.channel] === target.version) {
            verified = true
            break
          }
        }
      } catch {
        // Network errors and temporarily incomplete registry responses are retried below.
      }
      if (attempt + 1 < attempts) await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs))
    }
    if (!verified) throw new Error(`Registry did not verify ${target.name}@${target.version} on dist-tag ${target.channel} after ${attempts} attempts.`)
  }
}

function defaultGit(args: readonly string[], cwd: string): string {
  try {
    return execFileSync('git', [...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    // Keep git's own message: "could not push some refs" from a rate limit or a permission problem is the part
    // that says what to fix, and dropping stderr leaves only "git push failed".
    const stderr = (error as { stderr?: Buffer | string }).stderr
    const detail = typeof stderr === 'string' ? stderr : stderr?.toString('utf8') ?? ''
    const first = detail.split('\n').map((line) => line.trim()).filter((line) => line !== '').slice(-2).join(' ')
    throw new Error(`git ${args.join(' ')} failed${first === '' ? '' : `: ${first}`}`, { cause: error })
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Pushes one tag, retrying a rejected push. Pushing every tag in a burst makes GitHub reject one with
 * "could not push some refs" (a per-minute rate limit), and a single rejection used to abort the release after the
 * packages were already published. A ref that already points at this commit counts as done.
 */
function pushTag(execGit: GitRunner, cwd: string, remote: string, tag: string, sha: string): void {
  const attempts = 5
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      execGit(['push', remote, `refs/tags/${tag}`], cwd)
      return
    } catch (error) {
      lastError = error
      const remoteSha = execGit(['ls-remote', '--tags', remote, `refs/tags/${tag}`], cwd).trim().split(/\s+/)[0] ?? ''
      if (remoteSha.startsWith(sha)) return
      if (attempt + 1 < attempts) sleep(2_000 * 2 ** attempt)
    }
  }
  throw new Error(`Could not push release tag ${tag}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

export function tagAndPush(targets: readonly ReleaseTarget[], options: { readonly cwd: string; readonly remote?: string; readonly ref?: string; readonly execGit?: GitRunner }): void {
  const execGit = options.execGit ?? defaultGit
  const remote = options.remote ?? 'origin'
  const ref = options.ref ?? 'HEAD'
  const sha = execGit(['rev-parse', ref], options.cwd).trim()
  if (sha.length === 0) throw new Error(`Could not resolve git ref ${ref}.`)

  for (const target of targets) {
    const tag = `${target.name}@${target.version}`
    let existingSha: string | undefined
    try {
      existingSha = execGit(['rev-parse', '-q', '--verify', `refs/tags/${tag}^{}`], options.cwd).trim()
    } catch {
      existingSha = undefined
    }
    if (existingSha !== undefined && existingSha !== '') {
      if (existingSha !== sha) throw new Error(`Refusing to move existing tag ${tag}: it points to ${existingSha}, not ${sha}.`)
    } else {
      try {
        execGit(['tag', tag, sha], options.cwd)
      } catch {
        throw new Error(`Could not create release tag ${tag}.`)
      }
    }
    pushTag(execGit, options.cwd, remote, tag, sha)
  }
}

function defaultCommand(command: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }): void {
  try {
    execFileSync(command, [...args], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'ignore', 'ignore'] })
  } catch {
    throw new Error(`Command failed: ${command} ${args[0] ?? ''}.`)
  }
}

export async function runRelease(options: RunReleaseOptions): Promise<{ readonly published: readonly ReleasePackage[]; readonly verified: readonly ReleaseTarget[]; readonly tagged: readonly ReleaseTarget[] }> {
  const registry = normalizedRegistry(options.registry)
  const dryRun = options.dryRun ?? false
  const cwd = options.cwd ?? ROOT
  const packages = options.packages ?? workspacePackages()
  const unpublished = await findUnpublished(packages, { registry, token: options.token, fetchImpl: options.fetchImpl })
  if (unpublished.length === 0) {
    writeSummary(options.summaryFile, [], dryRun, options.token)
    return { published: [], verified: [], tagged: [] }
  }

  const targets: ReleaseTarget[] = unpublished.map(({ name, version, channel }) => ({ name, version, channel }))
  const npmrcDir = mkdtempSync(join(tmpdir(), 'factoria-release-'))
  const npmrc = join(npmrcDir, '.npmrc')
  const runCommand = options.runCommand ?? defaultCommand
  try {
    const registryUrl = new URL(registry)
    const npmrcLines = [`@factoria-js:registry=${registry}`]
    if (options.token !== undefined) npmrcLines.push(`//${registryUrl.host}${registryUrl.pathname.replace(/\/?$/, '/')}:_authToken=${options.token}`)
    writeFileSync(npmrc, `${npmrcLines.join('\n')}\n`, { mode: 0o600 })
    chmodSync(npmrc, 0o600)

    for (const pkg of unpublished) {
      const args = ['publish', '--no-git-checks', '--access', 'public', '--tag', pkg.channel]
      if (dryRun) args.push('--dry-run')
      runCommand('pnpm', args, {
        cwd: resolve(cwd, pkg.dir),
        env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrc },
      })
    }
    if (dryRun) {
      writeSummary(options.summaryFile, unpublished, true, options.token)
      return { published: unpublished, verified: [], tagged: [] }
    }

    for (const target of targets) {
      if (target.channel === 'latest') {
        runCommand('node', ['scripts/release-channel.ts', '--catch-up', target.name], {
          cwd,
          env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrc, REGISTRY: registry },
        })
      }
    }
    await verifyPublished(targets, { registry, token: options.token, fetchImpl: options.fetchImpl })
    if (options.skipTags !== true) tagAndPush(targets, { cwd, execGit: options.execGit })
    writeSummary(options.summaryFile, unpublished, false, options.token)
    return { published: unpublished, verified: targets, tagged: options.skipTags === true ? [] : targets }
  } catch (error) {
    throw sanitizedError(error, options.token)
  } finally {
    rmSync(npmrcDir, { recursive: true, force: true })
  }
}

function appendGithubOutput(path: string | undefined, shouldRun: boolean, count: number): void {
  if (path === undefined) return
  appendFileSync(path, `should_run=${shouldRun}\ncount=${count}\n`)
}

async function cli(args: readonly string[]): Promise<void> {
  const registry = process.env.REGISTRY ?? DEFAULT_REGISTRY
  // An unset GitHub secret arrives as an empty string; treat it as absent so no empty token reaches the npmrc.
  const token = [process.env.REGISTRY_TOKEN, process.env.GH_PACKAGES_TOKEN].find((value) => value !== undefined && value !== '')
  if (args.includes('--plan')) {
    const outputIndex = args.indexOf('--github-output')
    const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : undefined
    const unpublished = await findUnpublished(workspacePackages(), { registry, token })
    for (const pkg of unpublished) process.stdout.write(`${pkg.name}@${pkg.version} (${pkg.channel})\n`)
    appendGithubOutput(outputPath, unpublished.length > 0, unpublished.length)
    return
  }

  const dryRun = process.env.DRY_RUN === 'true'
  if (token === undefined && !dryRun) throw new Error('GH_PACKAGES_TOKEN or REGISTRY_TOKEN is required unless DRY_RUN=true.')
  await runRelease({ registry, token, dryRun, summaryFile: process.env.GITHUB_STEP_SUMMARY, skipTags: args.includes('--skip-tags') })
}

if (import.meta.main) {
  try {
    await cli(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${safeMessage(error, process.env.NPM_TOKEN ?? process.env.REGISTRY_TOKEN)}\n`)
    process.exitCode = 1
  }
}
