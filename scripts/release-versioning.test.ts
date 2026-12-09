/**
 * Every package shares one version (ADR 0017). Runs the real `changeset version` in a throwaway copy of the
 * package manifests, so what is checked is what a release manager gets: one changeset, for any package, moves
 * every package to the same new version.
 */
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const packages = readdirSync(join(root, 'packages')).filter((name) => existsSync(join(root, 'packages', name, 'package.json')))
const manifestOf = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, 'packages', name, 'package.json'), 'utf8')) as { name: string; version: string; private?: boolean }

/** Runs `changeset version` on a copy of the workspace manifests with `changeset` and returns name → version after. */
async function release(changeset: string): Promise<Map<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), 'fct-release-'))
  try {
    cpSync(join(root, '.changeset', 'config.json'), join(dir, '.changeset', 'config.json'), { recursive: true })
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - packages/*\n")
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'release-fixture', private: true, packageManager: 'pnpm@12.16.1' }))
    for (const name of packages) {
      mkdirSync(join(dir, 'packages', name), { recursive: true })
      cpSync(join(root, 'packages', name, 'package.json'), join(dir, 'packages', name, 'package.json'))
    }
    writeFileSync(join(dir, '.changeset', 'change.md'), changeset)
    await run(process.execPath, [join(root, 'node_modules', '@changesets', 'cli', 'bin.js'), 'version'], { cwd: dir, env: { ...process.env, CI: '1' } })
    assert.ok(existsSync(join(dir, 'packages', 'core', 'CHANGELOG.md')), 'per-package CHANGELOG is written')
    return new Map(packages.map((name) => [manifestOf(dir, name).name, manifestOf(dir, name).version] as const))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const publicPackages = packages.filter((name) => manifestOf(root, name).private !== true).map((name) => manifestOf(root, name).name)
const current = manifestOf(root, 'core').version

test('every public package is in the one fixed group, and they all share one version', () => {
  const config = JSON.parse(readFileSync(join(root, '.changeset', 'config.json'), 'utf8')) as { fixed?: string[][]; linked?: unknown[] }
  assert.equal(config.fixed?.length, 1, 'exactly one fixed group')
  assert.deepEqual([...(config.fixed?.[0] ?? [])].toSorted(), ['@factoria-js/*'])
  assert.deepEqual(config.linked ?? [], [])
  const versions = new Set(packages.map((name) => manifestOf(root, name).version))
  assert.deepEqual([...versions], [current], 'one version across packages/*')
})

test('a minor change in one package moves every package to the same new minor', async () => {
  const [major, minor] = current.split('.').map(Number) as [number, number]
  const moved = await release("---\n'@factoria-js/core': minor\n---\n\nA change in core only.\n")
  for (const name of publicPackages) assert.equal(moved.get(name), `${major}.${minor + 1}.0`, name)
})

test('a patch in another package moves every package to the same new patch', async () => {
  const [major, minor, patch] = current.split('.').map(Number) as [number, number, number]
  const moved = await release("---\n'@factoria-js/view': patch\n---\n\nA fix in view.\n")
  for (const name of publicPackages) assert.equal(moved.get(name), `${major}.${minor}.${patch + 1}`, name)
})
