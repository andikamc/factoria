import { existsSync, readdirSync, readFileSync } from '@factoria-js/support/fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The version of every public `@factoria-js/*` package, read from the workspace manifests in `packagesDir`.
 * Each package has its own version (Changesets without a `fixed` group), so this is a map, not one number.
 */
export function workspaceVersions(packagesDir: string): Record<string, string> {
  const versions: Record<string, string> = {}
  for (const dir of readdirSync(packagesDir).toSorted()) {
    const path = join(packagesDir, dir, 'package.json')
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as { name?: string; version?: string; private?: boolean }
    if (manifest.private === true || manifest.name === undefined || manifest.version === undefined) continue
    versions[manifest.name] = manifest.version
  }
  return versions
}

/**
 * The versions this CLI was released with. A built CLI reads `dist/framework-versions.json`, which the
 * package's `build` script writes from the workspace at publish time; running from source reads the
 * workspace directly. A package missing from the map falls back to this CLI's own version.
 */
export function frameworkVersions(): Record<string, string> {
  const built = new URL('./framework-versions.json', import.meta.url)
  if (existsSync(built)) return JSON.parse(readFileSync(built, 'utf8')) as Record<string, string>
  return workspaceVersions(fileURLToPath(new URL('../../', import.meta.url)))
}
