import { existsSync, readdirSync, readFileSync } from '@factoria-js/support/fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import type { PackageManager, PlannedChange, Recipe, RecipePlan } from '../contracts.ts'
import { builtinRecipe } from './builtin.ts'
import { addEnvKeys, addImport, addPlugin, assertValidTypeScript } from './codemod.ts'
import { isRecipe } from './define.ts'

const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
]

/**
 * The package manager of the project: `packageManager` in the nearest package.json, then the
 * nearest lockfile walking up (workspace roots hold it), then the agent that launched fct, then npm.
 */
export function detectPackageManager(rootDir: string, env: Readonly<Record<string, string | undefined>> = process.env): PackageManager {
  let dir = resolve(rootDir)
  while (true) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const field = (JSON.parse(readFileSync(manifest, 'utf8')) as { packageManager?: unknown }).packageManager
        if (typeof field === 'string') {
          const name = field.split('@')[0]
          if (name === 'pnpm' || name === 'npm' || name === 'yarn' || name === 'bun') return name
        }
      } catch {
        // An unreadable package.json falls through to the lockfile check.
      }
    }
    for (const [file, manager] of LOCKFILES) if (existsSync(join(dir, file))) return manager
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const agent = env.npm_config_user_agent ?? ''
  for (const manager of ['pnpm', 'yarn', 'bun'] as const) if (agent.startsWith(`${manager}/`)) return manager
  return 'npm'
}

/**
 * The install command for `packages`; `dev` installs them as devDependencies. `workspace` links
 * them from the surrounding pnpm workspace instead of the registry (`--workspace`), which is how
 * internal `@factoria-js/*` packages are added inside the framework monorepo.
 */
export function installCommand(manager: PackageManager, packages: readonly string[], dev: boolean, workspace = false): { command: string; args: string[] } {
  const verb = manager === 'npm' ? 'install' : 'add'
  const devFlag = manager === 'npm' ? '--save-dev' : '-D'
  return { command: manager, args: [verb, ...(dev ? [devFlag] : []), ...(workspace && manager === 'pnpm' ? ['--workspace'] : []), ...packages] }
}

/**
 * The root of the pnpm workspace that contains `rootDir` and lists a package for every name in
 * `packages`, or undefined. Only then can `pnpm add --workspace` link them.
 */
export function workspaceProviding(rootDir: string, packages: readonly string[]): string | undefined {
  let dir = resolve(rootDir)
  while (true) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) {
      const names = new Set<string>()
      for (const folder of ['packages']) {
        const base = join(dir, folder)
        if (!existsSync(base)) continue
        for (const entry of readdirSync(base, { withFileTypes: true })) {
          const manifest = join(base, entry.name, 'package.json')
          if (!entry.isDirectory() || !existsSync(manifest)) continue
          try {
            const name = (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }).name
            if (typeof name === 'string') names.add(name)
          } catch {
            // Skip unreadable manifests.
          }
        }
      }
      return packages.every((name) => names.has(name)) ? dir : undefined
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Dependencies already declared in the project's package.json (any section). */
function declaredDependencies(rootDir: string): ReadonlySet<string> {
  const manifest = join(rootDir, 'package.json')
  if (!existsSync(manifest)) return new Set()
  const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, Record<string, string> | undefined>
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ])
}

/**
 * Finds the recipe for `name`: a built-in recipe for first-party packages, otherwise the default
 * export of the installed package's `./recipe` subpath. Never runs anything else from the package.
 */
export async function resolveRecipe(name: string, rootDir: string): Promise<Recipe> {
  const builtin = builtinRecipe(name)
  if (builtin !== undefined) return builtin
  let entry: string
  try {
    entry = createRequire(join(rootDir, 'package.json')).resolve(`${name}/recipe`)
  } catch (cause) {
    throw new FactoriaError(
      'FCT_E063',
      `No recipe for "${name}". It is not a built-in recipe, and "${name}/recipe" could not be resolved (install the package first).`,
      { cause },
    )
  }
  let loaded: { default?: unknown }
  try {
    loaded = (await import(pathToFileURL(entry).href)) as { default?: unknown }
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code
    const hint =
      code === 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING'
        ? ' The package ships its recipe as .ts; published packages must ship .js (Node does not run TypeScript under node_modules).'
        : ''
    throw new FactoriaError('FCT_E063', `"${name}/recipe" could not be loaded.${hint}`, { cause })
  }
  if (!isRecipe(loaded.default)) {
    throw new FactoriaError('FCT_E063', `"${name}/recipe" does not default-export a recipe made with defineRecipe().`)
  }
  return loaded.default
}

function read(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

/**
 * Computes every change `recipe` makes, without writing anything. The config codemod result is
 * syntax-checked; a recipe file that already exists with other content stops the plan (FCT_E064).
 */
export function planRecipe(recipe: Recipe, rootDir: string, configFile: string, env: Readonly<Record<string, string | undefined>> = process.env): RecipePlan {
  const changes: PlannedChange[] = []
  const root = resolve(rootDir)

  const before = readFileSync(configFile, 'utf8')
  let after = before
  for (const entry of recipe.imports ?? []) after = addImport(after, entry)
  for (const plugin of recipe.plugins ?? []) after = addPlugin(after, plugin)
  if (after !== before) {
    assertValidTypeScript(after, `add ${[...(recipe.plugins ?? [])].join(', ')} to factoria.config.ts`)
    changes.push({ path: relative(root, configFile), action: 'update', before, after })
  }

  for (const file of recipe.files ?? []) {
    const target = resolve(root, file.path)
    if (target !== root && !target.startsWith(root + sep)) {
      throw new FactoriaError('FCT_E064', `[${recipe.package}] Recipe file "${file.path}" is outside the project.`)
    }
    const existing = read(target)
    if (existing === undefined) changes.push({ path: file.path, action: 'create', before: undefined, after: file.content })
    else if (existing !== file.content) {
      // Never overwrite the user's file; stop before anything is written.
      throw new FactoriaError(
        'FCT_E064',
        `[${recipe.package}] "${file.path}" already exists with other content. Move it aside to let the recipe create it, or merge the recipe's version by hand.`,
      )
    }
  }

  if ((recipe.env ?? []).length > 0) {
    const envPath = join(root, '.env.example')
    const envBefore = read(envPath)
    const envAfter = addEnvKeys(envBefore ?? '', recipe.env ?? [])
    if (envAfter !== (envBefore ?? '')) changes.push({ path: '.env.example', action: envBefore === undefined ? 'create' : 'update', before: envBefore, after: envAfter })
  }

  const packageManager = detectPackageManager(root, env)
  const declared = declaredDependencies(root)
  const deps = (recipe.dependencies ?? [recipe.package]).filter((dep) => !declared.has(dep))
  const devDeps = (recipe.devDependencies ?? []).filter((dep) => !declared.has(dep))
  if (deps.length > 0 && devDeps.length > 0) {
    // One recipe runs one install command; a package with dev-only helpers ships a second recipe.
    throw new FactoriaError('FCT_E064', `[${recipe.package}] A recipe may install dependencies or devDependencies, not both.`)
  }
  let install: RecipePlan['install']
  const toInstall = deps.length > 0 ? deps : devDeps
  const linked = packageManager === 'pnpm' && toInstall.length > 0 && workspaceProviding(root, toInstall) !== undefined
  if (deps.length > 0) install = installCommand(packageManager, deps, false, linked)
  else if (devDeps.length > 0) install = installCommand(packageManager, devDeps, true, linked)

  return { recipe, packageManager, install, changes }
}

/** Lines of `text`, without the empty entry a trailing newline would add. */
function linesOf(text: string): string[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** A unified-style diff of one planned change, for the confirmation prompt. */
export function renderDiff(change: PlannedChange): string {
  if (change.before === undefined) {
    return [`+++ ${change.path} (new file)`, ...linesOf(change.after).map((line) => `+ ${line}`)].join('\n')
  }
  const a = linesOf(change.before)
  const b = linesOf(change.after)
  // Longest common subsequence over lines: config files are small, so O(n·m) is fine.
  const table: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }
  const ops: { kind: ' ' | '-' | '+'; text: string }[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ kind: ' ', text: a[i]! })
      i++
      j++
    } else if (i < a.length && (j === b.length || table[i + 1]![j]! >= table[i]![j + 1]!)) {
      // Removals before additions, as in `diff -u`.
      ops.push({ kind: '-', text: a[i++]! })
    } else {
      ops.push({ kind: '+', text: b[j++]! })
    }
  }
  // Show changed lines with two lines of context; collapse long unchanged runs.
  const CONTEXT = 2
  const keep = ops.map((op, index) => op.kind !== ' ' || ops.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some((near) => near.kind !== ' '))
  const lines = [`--- ${change.path}`, `+++ ${change.path}`]
  let skipped = false
  ops.forEach((op, index) => {
    if (!keep[index]) {
      if (!skipped) lines.push('  …')
      skipped = true
      return
    }
    skipped = false
    lines.push(`${op.kind} ${op.text}`)
  })
  return lines.join('\n')
}
