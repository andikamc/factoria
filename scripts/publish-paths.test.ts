/**
 * Every path a published package points at (publishConfig exports, bin, main, types) must be produced by
 * its build and be inside its `files`. 1.0.0 shipped `@factoria-js/console` with a `bin` at `dist/bin/fct.js`
 * that the build never wrote (the source lived outside `src/`), so `fct` failed to start in every app.
 *
 * The check maps each `dist/...` target back to the `src/...` file the build compiles it from, so it runs
 * without building first.
 */
import { strict as assert } from 'node:assert'
import { existsSync, readdirSync, readFileSync } from '@factoria-js/support/fs'
import { join } from 'node:path'
import { test } from 'node:test'

const root = join(import.meta.dirname, '..')

interface Manifest {
  readonly name: string
  readonly files?: readonly string[]
  readonly main?: string
  readonly types?: string
  readonly bin?: string | Readonly<Record<string, string>>
  readonly exports?: unknown
  readonly publishConfig?: Partial<Manifest>
}

function targets(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (value !== null && typeof value === 'object') for (const entry of Object.values(value)) targets(entry, out)
  return out
}

/** `./dist/a/b.js` or `./dist/a/b.d.ts` → `src/a/b.ts`, which `tsc -p tsconfig.build.json` (rootDir src) compiles. */
function sourceOf(target: string): string | undefined {
  const match = /^\.?\/?dist\/(.+?)(?:\.d\.ts|\.js)$/.exec(target)
  return match === null ? undefined : `src/${match[1]}.ts`
}

test('every published entry point is built from src and shipped in files', () => {
  const problems: string[] = []
  for (const dir of readdirSync(join(root, 'packages'))) {
    const pkgDir = join(root, 'packages', dir)
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as Manifest
    const published = { ...manifest, ...manifest.publishConfig }
    const paths = [...new Set(targets([published.exports, published.bin, published.main, published.types]))].filter((path) => !path.includes('*'))
    for (const path of paths) {
      const normalized = path.replace(/^\.\//, '')
      if (!(manifest.files ?? []).some((entry) => normalized.startsWith(entry.replace(/^\.\//, '').replace(/\/$/, '')))) {
        problems.push(`${manifest.name}: ${path} is not inside "files", so it is not in the tarball`)
        continue
      }
      const source = sourceOf(normalized)
      if (source === undefined) continue
      if (!existsSync(join(pkgDir, source))) problems.push(`${manifest.name}: ${path} would be built from ${source}, which does not exist`)
    }
  }
  assert.deepEqual(problems, [])
})

// npm always packs README and LICENSE, but not CHANGELOG.md: without it in `files`, an app's upgrade tooling sees no changelog.
test('every package with a CHANGELOG.md ships it', () => {
  const missing: string[] = []
  for (const dir of readdirSync(join(root, 'packages'))) {
    const pkgDir = join(root, 'packages', dir)
    if (!existsSync(join(pkgDir, 'CHANGELOG.md'))) continue
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as Manifest
    if (!(manifest.files ?? []).includes('CHANGELOG.md')) missing.push(manifest.name)
  }
  assert.deepEqual(missing, [])
})
