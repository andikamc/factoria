/**
 * dependency guard: 30 of the 48 packages ship with no third-party runtime dependency at all, and the
 * rest are engines, optional protocol drivers or the app's own view layer. This script keeps that
 * property on purpose: a package outside the allow-list that gains a runtime `dependencies` entry
 * fails here, and the failure names the new dependency so a human decides whether the trade is worth it.
 *
 * Only `dependencies` count. `peerDependencies` are the optional drivers (hono, vue, …) that the app
 * installs itself when it wants the driver; `devDependencies` are build and test tools.
 *
 *   node scripts/dependency-guard.ts
 */
import { existsSync, readdirSync, readFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'

/** Packages that may carry a third-party runtime dependency, each with its reason. */
export const ALLOWED_RUNTIME_DEPENDENCIES: Readonly<Record<string, string>> = {
  console: 'esbuild, the per-file transform of `fct build` (minified by default). @factoria-js/console is a devDependency of every generated app, so esbuild never reaches a production image',
  database: 'the PostgreSQL and MySQL wire protocols (pg, mysql2), loaded only when a connection uses them',
  fastify: 'the Fastify HTTP server this driver wraps',
  graphql: 'the GraphQL protocol',
  grpc: 'the Connect/gRPC protocol',
  libsql: 'the libSQL wire protocol',
  mongodb: 'the MongoDB wire protocol',
  mssql: 'the SQL Server wire protocol',
  oracle: 'the Oracle wire protocol',
  sentry: 'the Sentry SDK this plugin reports through',
}

/** Every third-party runtime dependency found, keyed by package directory. */
export function runtimeDependencies(root: string): Record<string, readonly string[]> {
  const found: Record<string, string[]> = {}
  for (const dir of readdirSync(resolve(root, 'packages')).toSorted()) {
    const path = resolve(root, 'packages', dir, 'package.json')
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as { dependencies?: Record<string, string> }
    const names = Object.keys(manifest.dependencies ?? {}).filter((name) => !name.startsWith('@factoria-js/'))
    if (names.length > 0) found[dir] = names.toSorted()
  }
  return found
}

/** Problems: new third-party runtime dependencies outside the allow-list, or a stale allow-list entry. */
export function check(found: Readonly<Record<string, readonly string[]>>, allowed: Readonly<Record<string, string>> = ALLOWED_RUNTIME_DEPENDENCIES): string[] {
  const problems: string[] = []
  for (const [dir, names] of Object.entries(found)) {
    if (!(dir in allowed)) problems.push(`${dir}: new third-party runtime dependencies ${names.join(', ')} (add the package to the allow-list with a reason, or move the dependency to peerDependencies)`)
  }
  for (const dir of Object.keys(allowed)) {
    if (!(dir in found)) problems.push(`${dir}: in the allow-list but has no third-party runtime dependencies (remove the entry)`)
  }
  return problems.toSorted()
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const found = runtimeDependencies(root)
  const problems = check(found)
  const total = Object.values(found).reduce((sum, names) => sum + names.length, 0)
  const packageCount = Object.keys(found).length
  if (problems.length > 0) {
    console.error(`Dependency guard failed (${problems.length} problems):\n${problems.map((line) => `  - ${line}`).join('\n')}`)
    process.exitCode = 1
  } else {
    console.log(`Dependency guard passed: ${total} third-party runtime dependencies across ${packageCount} packages (${Object.keys(ALLOWED_RUNTIME_DEPENDENCIES).length} allow-listed), the rest are dependency-free.`)
  }
}
