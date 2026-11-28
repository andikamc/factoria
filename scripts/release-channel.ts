/**
 * The release channel of the version being published, as an npm dist-tag. pnpm puts every version on `latest`
 * unless `--tag` says otherwise, prerelease or not (checked with pnpm 12.16.1), so a beta published without a
 * tag becomes what `pnpm add @factoria-js/core` installs. `.github/workflows/publish.yml` passes this tag.
 *
 *   1.5.0          → latest   (stable)
 *   1.5.0-beta.0   → beta
 *   1.6.0-alpha.3  → alpha
 *   1.5.0-rc.1     → rc
 *
 * Every @factoria-js/* package has its own version (no Changesets `fixed` group), and each release is one git tag per
 * package, `@factoria-js/<name>@<version>`, made by `--tags-since` below (not `changeset tag`, which tags every untagged package). The tag must equal that package's version.
 *   node scripts/release-channel.ts                          list every package with its version and dist-tag
 *   node scripts/release-channel.ts @factoria-js/http@1.7.0      check the tag, then print "<name> <dist-tag> <dir>"
 *   node scripts/release-channel.ts --tags-since <git-ref>   print the tags of the versions changed since <git-ref>
 *   node scripts/release-channel.ts --catch-up <name>        after a stable publish, move that package's stale tags
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

/** The prerelease channels this project publishes, in order of maturity. */
export const CHANNELS = ['alpha', 'beta', 'rc'] as const
export type Channel = (typeof CHANNELS)[number] | 'latest'

/** Strict SemVer 2.0: MAJOR.MINOR.PATCH, an optional prerelease, an optional build. */
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*))?(?:\+([\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*))?$/

/**
 * The dist-tag for `version`. A prerelease must be `<channel>.<n>` (`beta.0`), so a typo such as `1.5.0-bta.0`
 * or a bare `1.5.0-beta` fails here instead of publishing under a tag nobody installs.
 */
export function channelOf(version: string): Channel {
  const match = SEMVER.exec(version)
  if (match === null) throw new Error(`"${version}" is not a SemVer version.`)
  const prerelease = match[4]
  if (prerelease === undefined) return 'latest'
  const parts = /^([a-z]+)\.(0|[1-9]\d*)$/.exec(prerelease)
  if (parts === null || !(CHANNELS as readonly string[]).includes(parts[1]!)) {
    throw new Error(`"${version}": a prerelease must be ${CHANNELS.map((channel) => `${channel}.<n>`).join(', ')}, e.g. 1.5.0-beta.0.`)
  }
  return parts[1] as Channel
}

interface PublicPackage {
  readonly name: string
  readonly version: string
  /** Workspace folder, relative to the repository root (`packages/http`). */
  readonly dir: string
}

/** Public @factoria-js/* packages with their own versions, from `packagesDir` (default: this repository's). */
export function workspacePackages(packagesDir = join(root, 'packages')): PublicPackage[] {
  const found: PublicPackage[] = []
  for (const dir of readdirSync(packagesDir).toSorted()) {
    let manifest: { name?: string; version?: string; private?: boolean }
    try {
      manifest = JSON.parse(readFileSync(join(packagesDir, dir, 'package.json'), 'utf8')) as typeof manifest
    } catch {
      continue
    }
    if (manifest.private === true || manifest.name === undefined || manifest.version === undefined) continue
    found.push({ name: manifest.name, version: manifest.version, dir: `packages/${dir}` })
  }
  return found
}

/** `@factoria-js/http@1.7.0-beta.0` → name and version. The version is everything after the last `@`. */
export function parseReleaseTag(tag: string): { readonly name: string; readonly version: string } {
  const at = tag.lastIndexOf('@')
  if (!tag.startsWith('@factoria-js/') || at <= '@factoria-js/'.length) throw new Error(`"${tag}" is not a release tag: expected @factoria-js/<package>@<version>, e.g. @factoria-js/http@1.7.0.`)
  const name = tag.slice(0, at)
  const version = tag.slice(at + 1)
  channelOf(version)
  return { name, version }
}

/** The package a release tag names, checked against the workspace: it must exist and be on exactly that version. */
export function releaseOf(tag: string, packages: readonly PublicPackage[] = workspacePackages()): PublicPackage & { readonly channel: Channel } {
  const { name, version } = parseReleaseTag(tag)
  const pkg = packages.find((candidate) => candidate.name === name)
  if (pkg === undefined) throw new Error(`The tag ${tag} names ${name}, which is not a public workspace package.`)
  if (pkg.version !== version) throw new Error(`The tag ${tag} does not match ${name}'s version ${pkg.version}: tag ${name}@${pkg.version}, or run changeset version first.`)
  return { ...pkg, channel: channelOf(version) }
}

/**
 * The release tags of the packages whose version differs between `before` and `after` (name → version maps):
 * what `changeset version` bumped. A package new in `after` is included; one removed is not.
 */
export function changedReleaseTags(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): string[] {
  return Object.entries(after)
    .filter(([name, version]) => before[name] !== version)
    .map(([name, version]) => `${name}@${version}`)
    .toSorted()
}

/** name → version of every public package as of git `ref` (packages that did not exist then are absent). */
function versionsAt(ref: string): Record<string, string> {
  const versions: Record<string, string> = {}
  for (const pkg of workspacePackages()) {
    try {
      const manifest = JSON.parse(execFileSync('git', ['show', `${ref}:${pkg.dir}/package.json`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as { version?: string }
      if (manifest.version !== undefined) versions[pkg.name] = manifest.version
    } catch {
      // Not in that commit: a new package.
    }
  }
  return versions
}

/** The numeric core and the dot-separated prerelease identifiers of a version. */
function parseVersion(version: string): { readonly core: readonly number[]; readonly pre: readonly string[] } {
  const match = SEMVER.exec(version)
  if (match === null) throw new Error(`"${version}" is not a SemVer version.`)
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] === undefined ? [] : match[4].split('.') }
}

/** SemVer precedence: negative when `a` sorts before `b`. A prerelease sorts before its release (`1.5.0-beta.0` < `1.5.0`). */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let index = 0; index < 3; index++) if (left.core[index] !== right.core[index]) return left.core[index]! - right.core[index]!
  if (left.pre.length === 0 || right.pre.length === 0) return right.pre.length - left.pre.length
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index++) {
    const x = left.pre[index]
    const y = right.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y)
    if (numeric) return Number(x) - Number(y)
    if (/^\d+$/.test(x)) return -1
    if (/^\d+$/.test(y)) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * The prerelease tags to move after a stable release: every channel tag whose version is older than `stable`.
 * A tag already ahead (a `1.6.0-alpha.0` while releasing `1.5.0`) is kept, so work in progress stays installable.
 */
export function staleChannelTags(distTags: Readonly<Record<string, string>>, stable: string): string[] {
  return CHANNELS.filter((channel) => distTags[channel] !== undefined && compareVersions(distTags[channel]!, stable) < 0)
}

/** The auth token for `registry` from an npmrc (`//host/path/:_authToken=…`). */
export function tokenFor(registry: string, npmrc: string): string | undefined {
  const key = registry.replace(/^https?:/, '').replace(/\/?$/, '/')
  for (const line of npmrc.split('\n')) {
    // The key holds a host[:port]/path, so up to the last ":_authToken" (the host may carry a port).
    const match = /^\s*(\/\/\S+?):_authToken\s*=\s*(.+?)\s*$/.exec(line)
    if (match !== null && match[1]!.replace(/\/?$/, '/') === key) return match[2]
  }
  return undefined
}

/**
 * After a stable release of one package: point each of its stale prerelease tags at the stable version. Uses the
 * npm registry API directly (`GET /-/package/<name>/dist-tags`, `PUT /-/package/<name>/dist-tags/<tag>` to move
 * one), which npm-compatible registries implement, so the runner needs Node only. REGISTRY and NPM_CONFIG_USERCONFIG (the
 * npmrc holding the token) are set by publish.yml. Never moves `latest`, and never touches another package.
 */
async function catchUp(name: string): Promise<void> {
  const registry = process.env.REGISTRY?.replace(/\/?$/, '/')
  if (registry === undefined || registry === '/') throw new Error('Set REGISTRY to the npm registry URL.')
  const npmrc = process.env.NPM_CONFIG_USERCONFIG === undefined ? '' : readFileSync(process.env.NPM_CONFIG_USERCONFIG, 'utf8')
  const token = tokenFor(registry, npmrc)
  if (token === undefined) throw new Error(`No _authToken for ${registry} in the npmrc NPM_CONFIG_USERCONFIG names.`)
  const pkg = workspacePackages().find((candidate) => candidate.name === name)
  if (pkg === undefined) throw new Error(`${name} is not a public workspace package.`)
  const stable = pkg.version
  if (channelOf(stable) !== 'latest') throw new Error(`${name}@${stable} is a prerelease: --catch-up only runs for a stable release.`)
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' }
  const encoded = name.replace('/', '%2f')
  // The same endpoint `npm dist-tag ls` reads.
  const response = await fetch(`${registry}-/package/${encoded}/dist-tags`, { headers })
  if (response.status === 404) return
  if (!response.ok) throw new Error(`GET ${name} dist-tags: HTTP ${response.status}`)
  const tags = (await response.json()) as Record<string, string>
  let moved = 0
  for (const channel of staleChannelTags(tags, stable)) {
    const put = await fetch(`${registry}-/package/${encoded}/dist-tags/${channel}`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(stable),
    })
    if (!put.ok) throw new Error(`Moving ${name} ${channel} to ${stable}: HTTP ${put.status} ${await put.text()}`)
    process.stdout.write(`${name}: ${channel} ${tags[channel]} → ${stable}\n`)
    moved++
  }
  process.stdout.write(`${name}: prerelease tags moved to ${stable}: ${moved}.\n`)
}

async function main(args: readonly string[]): Promise<void> {
  const [first, second] = args
  if (first === '--catch-up') {
    if (second === undefined) throw new Error('Usage: --catch-up @factoria-js/<package>')
    await catchUp(second)
  } else if (first === '--tags-since') {
    if (second === undefined) throw new Error('Usage: --tags-since <git-ref>')
    const current = Object.fromEntries(workspacePackages().map((pkg) => [pkg.name, pkg.version]))
    for (const tag of changedReleaseTags(versionsAt(second), current)) process.stdout.write(`${tag}\n`)
  } else if (first !== undefined) {
    // "<name> <dist-tag> <dir>" on one line, so the workflow reads all three: `read -r name tag dir <<EOF …`.
    const release = releaseOf(first)
    process.stdout.write(`${release.name} ${release.channel} ${release.dir}\n`)
  } else {
    for (const pkg of workspacePackages()) process.stdout.write(`${pkg.name}@${pkg.version} ${channelOf(pkg.version)}\n`)
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exit(1)
  }
}
