/**
 * Writes `dist/framework-versions.json`: the version of every public `@factoria-js/*` package at build time. The built
 * `fct new` reads it to pin each dependency to the version that package had when this CLI was released. Run by
 * this package's `build` script, after `tsc`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { workspaceVersions } from '../src/framework-versions.ts'

const out = new URL('../dist/framework-versions.json', import.meta.url)
mkdirSync(new URL('./', out), { recursive: true })
const versions = workspaceVersions(fileURLToPath(new URL('../../', import.meta.url)))
writeFileSync(out, `${JSON.stringify(versions, null, 2)}\n`)
console.log(`Wrote ${Object.keys(versions).length} framework versions to dist/framework-versions.json.`)
