/**
 * The packages whose tests a change can affect: each package with a changed file under `packages/<dir>/`, plus every
 * package that depends on one of them, directly or transitively (any dependency kind). A change outside `packages/`
 * that is not documentation, a changeset or an example (root files, scripts/, .github/, the lockfile) affects every
 * package, as does a base commit git does not know.
 *
 *   node scripts/affected-packages.ts --base <sha> [--head <ref>] [--github-output <file>]
 *
 * An empty or missing `--base` means "all". `--github-output` writes `all=true|false` and `packages=` as a list with a
 * leading and a trailing space (` core http `), so `contains(outputs.packages, ' core ')` matches exactly one package.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const
const ZERO_SHA = /^0+$/
const NEUTRAL_PREFIXES = ['docs/', '.changeset/', 'examples/']

export type GitRunner = (args: readonly string[]) => string

export interface PackageNode {
  /** Folder under packages/, which is also the name of the CI step that tests it. */
  readonly dir: string
  /** Folders of the workspace packages this package depends on, in any dependency field. */
  readonly dependsOn: readonly string[]
}

export interface Affected {
  readonly all: boolean
  readonly packages: readonly string[]
  readonly reason: string
}

/** Reads packages/<dir>/package.json and maps workspace dependency names to folders. */
export function readPackageNodes(packagesDir = join(ROOT, 'packages')): PackageNode[] {
  const manifests = readdirSync(packagesDir).toSorted().flatMap((dir) => {
    const file = join(packagesDir, dir, 'package.json')
    if (!existsSync(file)) return []
    return [{ dir, manifest: JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> }]
  })
  const dirByName = new Map<string, string>()
  for (const { dir, manifest } of manifests) dirByName.set(String(manifest.name ?? dir), dir)

  return manifests.map(({ dir, manifest }) => {
    const names = DEPENDENCY_FIELDS.flatMap((field) => Object.keys((manifest[field] ?? {}) as Record<string, string>))
    const dependsOn = [...new Set(names.map((name) => dirByName.get(name)).filter((value): value is string => value !== undefined))]
    return { dir, dependsOn }
  })
}

/** Folder of the package a changed file belongs to, or undefined when the file is not inside packages/<dir>/. */
function packageDirOf(file: string): string | undefined {
  return /^packages\/([^/]+)\//.exec(file)?.[1]
}

function isNeutral(file: string): boolean {
  if (NEUTRAL_PREFIXES.some((prefix) => file.startsWith(prefix))) return true
  return !file.includes('/') && file.endsWith('.md')
}

/** The folders a set of changed files touches, directly or through a dependency. Sorted. */
export function affectedPackages(changedFiles: readonly string[], nodes: readonly PackageNode[]): string[] {
  const known = new Set(nodes.map((node) => node.dir))
  const dependents = new Map<string, string[]>()
  for (const node of nodes) {
    for (const dependency of node.dependsOn) dependents.set(dependency, [...(dependents.get(dependency) ?? []), node.dir])
  }

  const affected = new Set<string>()
  const queue: string[] = []
  for (const file of changedFiles) {
    const dir = packageDirOf(file)
    if (dir !== undefined && known.has(dir) && !affected.has(dir)) {
      affected.add(dir)
      queue.push(dir)
    }
  }
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const dependent of dependents.get(next) ?? []) {
      if (!affected.has(dependent)) {
        affected.add(dependent)
        queue.push(dependent)
      }
    }
  }
  return [...affected].toSorted()
}

/** Why every package is affected, or undefined when the changed files stay inside packages/ or the neutral paths. */
export function allReason(changedFiles: readonly string[]): string | undefined {
  const outside = changedFiles.find((file) => packageDirOf(file) === undefined && !isNeutral(file))
  return outside === undefined ? undefined : `${outside} is outside packages/ and the documentation paths`
}

export function decide(changedFiles: readonly string[], nodes: readonly PackageNode[], baseKnown: boolean): Affected {
  const everyPackage = nodes.map((node) => node.dir).toSorted()
  if (!baseKnown) return { all: true, packages: everyPackage, reason: 'the base commit is missing or unknown to git' }
  const reason = allReason(changedFiles)
  if (reason !== undefined) return { all: true, packages: everyPackage, reason }
  return { all: false, packages: affectedPackages(changedFiles, nodes), reason: 'changes inside packages/' }
}

export function isBaseKnown(base: string, git: GitRunner): boolean {
  if (base === '' || ZERO_SHA.test(base)) return false
  try {
    git(['cat-file', '-e', `${base}^{commit}`])
    return true
  } catch {
    return false
  }
}

/** Changed files from `base` to `head`. Renames are listed as a delete and an add, so the old path counts too. */
export function changedFilesBetween(base: string, head: string, git: GitRunner): string[] {
  return git(['diff', '--no-renames', '--name-only', '-z', base, head]).split('\0').filter((file) => file !== '')
}

function manifestWithoutVersion(ref: string, file: string, git: GitRunner): string | undefined {
  try {
    const { version: _version, ...rest } = JSON.parse(git(['show', `${ref}:${file}`])) as Record<string, unknown>
    return JSON.stringify(rest)
  } catch {
    return undefined
  }
}

/**
 * Drops what `changeset version` writes and no test reads: a package's CHANGELOG.md, and a package.json whose only
 * change is its `version` (workspace ranges do not move with it). A release commit on top of tested code then runs
 * no package tests. A widened peer range or any other manifest change still counts.
 */
export function withoutReleaseBookkeeping(changedFiles: readonly string[], base: string, head: string, git: GitRunner): string[] {
  return changedFiles.filter((file) => {
    if (/^packages\/[^/]+\/CHANGELOG\.md$/.test(file)) return false
    if (!/^packages\/[^/]+\/package\.json$/.test(file)) return true
    const before = manifestWithoutVersion(base, file, git)
    return before === undefined || before !== manifestWithoutVersion(head, file, git)
  })
}

function gitInRoot(args: readonly string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function main(args: readonly string[]): void {
  const base = optionValue(args, '--base') ?? ''
  const head = optionValue(args, '--head') ?? 'HEAD'
  const outputPath = optionValue(args, '--github-output')
  const nodes = readPackageNodes()
  const baseKnown = isBaseKnown(base, gitInRoot)
  const changed = baseKnown ? changedFilesBetween(base, head, gitInRoot) : []
  const result = decide(withoutReleaseBookkeeping(changed, base, head, gitInRoot), nodes, baseKnown)

  process.stdout.write(`base ${base || '(none)'} → head ${head}: ${changed.length} changed file(s)\n`)
  process.stdout.write(result.all ? `all ${result.packages.length} packages: ${result.reason}\n` : `affected ${result.packages.length} of ${nodes.length} packages: ${result.packages.join(', ') || 'none'}\n`)
  if (outputPath !== undefined) {
    appendFileSync(outputPath, `all=${result.all}\npackages= ${result.packages.join(' ')} \n`)
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 1
  }
}
