/**
 * `fct upgrade`: runs the codemods each package ships for a major-version jump.
 *
 * A package lists its codemods in package.json: `"factoria": { "codemods": "./codemods/index.ts" }`.
 * That module's default export is an array of {@link Codemod}. A codemod is a pure function from a
 * source file to a new source (or `undefined` for "no change"); the runner applies it to every
 * `.ts` file of the app outside node_modules/dist, writes changed files, and bumps the dependency.
 * `--dry-run` reports what would change and writes nothing. Codemods run in name order per package.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from '@factoria-js/support/fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'

export interface Codemod {
  /** Stable id, e.g. `http-2-route-options`. */
  readonly name: string
  readonly description: string
  /** The package major this upgrades FROM, e.g. 1 for 1.x → 2.x. */
  readonly from: number
  transform(source: string, file: string): string | undefined
}

export interface UpgradeChange {
  readonly file: string
  readonly codemods: readonly string[]
}

export interface UpgradePlan {
  readonly packages: readonly { readonly name: string; readonly from: string; readonly to: string; readonly codemods: readonly string[] }[]
  readonly changes: readonly UpgradeChange[]
}

const SKIP = new Set(['node_modules', 'dist', '.git', 'coverage', 'storage'])

function sources(root: string, dir = root): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) out.push(...sources(root, path))
    } else if (/\.(ts|mts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(path)
  }
  return out.toSorted()
}

const majorOf = (version: string): number => Number(/(\d+)\./.exec(version)?.[1] ?? Number.NaN)

/** The codemods of one installed package, read from its package.json `factoria.codemods`. */
async function codemodsOf(root: string, name: string): Promise<readonly Codemod[]> {
  const manifest = join(root, 'node_modules', name, 'package.json')
  if (!existsSync(manifest)) return []
  const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { factoria?: { codemods?: string } }
  if (pkg.factoria?.codemods === undefined) return []
  const module = (await import(pathToFileURL(resolve(join(root, 'node_modules', name), pkg.factoria.codemods)).href)) as { default?: unknown }
  if (!Array.isArray(module.default)) throw new FactoriaError('FCT_E098', `${name}: factoria.codemods must default-export an array of codemods.`)
  return module.default as Codemod[]
}

/**
 * Plans (and with `write`, applies) the upgrade of every `@factoria-js/*` dependency to `target`
 * (`2.0.0`, or a per-package map). Only codemods whose `from` lies in [current major, target major)
 * run, in major order, so 1 → 3 applies the 1→2 then the 2→3 codemods.
 */
export async function upgradeProject(root: string, target: string | Readonly<Record<string, string>>, write: boolean): Promise<UpgradePlan> {
  const manifestPath = join(root, 'package.json')
  if (!existsSync(manifestPath)) throw new FactoriaError('FCT_E098', `package.json was not found in ${root}.`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, Record<string, string> | undefined>
  const packages: { name: string; from: string; to: string; codemods: Codemod[]; field: 'dependencies' | 'devDependencies' }[] = []
  for (const field of ['dependencies', 'devDependencies'] as const) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      if (!name.startsWith('@factoria-js/')) continue
      const to = typeof target === 'string' ? target : target[name]
      if (to === undefined || range.startsWith('workspace:')) continue
      const fromMajor = majorOf(range)
      const toMajor = majorOf(to)
      if (!(toMajor > fromMajor)) continue
      const all = await codemodsOf(root, name)
      const selected = all.filter((codemod) => codemod.from >= fromMajor && codemod.from < toMajor).toSorted((a, b) => a.from - b.from || a.name.localeCompare(b.name))
      packages.push({ name, from: range, to, codemods: selected, field })
    }
  }
  const ordered = packages.flatMap((entry) => entry.codemods)
  const changes: UpgradeChange[] = []
  for (const file of sources(root)) {
    const original = readFileSync(file, 'utf8')
    let current = original
    const applied: string[] = []
    for (const codemod of ordered) {
      const next = codemod.transform(current, relative(root, file))
      if (next !== undefined && next !== current) {
        current = next
        applied.push(codemod.name)
      }
    }
    if (applied.length > 0) {
      changes.push({ file: relative(root, file), codemods: applied })
      if (write) writeFileSync(file, current)
    }
  }
  if (write && packages.length > 0) {
    for (const entry of packages) manifest[entry.field]![entry.name] = `^${entry.to.replace(/^\^/, '')}`
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }
  return { packages: packages.map((entry) => ({ name: entry.name, from: entry.from, to: entry.to, codemods: entry.codemods.map((codemod) => codemod.name) })), changes }
}
