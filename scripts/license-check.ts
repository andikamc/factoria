/**
 * copyleft check: fails when any installed dependency (dev included) declares a GPL,
 * AGPL or LGPL licence, or one that pnpm cannot identify. Reads `pnpm licenses list --json`.
 *
 *   node scripts/license-check.ts            # uses `pnpm` from PATH
 *   PNPM="npx -y pnpm@12.16.1" node scripts/license-check.ts
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

interface Entry {
  readonly name: string
  readonly versions: readonly string[]
}

/** SPDX identifiers (or expression parts) that put copyleft obligations on an internal, unpublished product. */
export function isCopyleft(license: string): boolean {
  const upper = license.toUpperCase()
  // An `OR` expression is acceptable when any branch is permissive.
  const branches = upper.split(/\s+OR\s+/).map((branch) => branch.replaceAll(/[()]/g, '').trim())
  return branches.every((branch) => /\b(A?GPL|LGPL)\b|GPL-|AGPL-|LGPL-/.test(branch))
}

/** Licences that could not be identified are failures too: a human must review them. */
export function isUnknown(license: string): boolean {
  const upper = license.trim().toUpperCase()
  return upper === '' || upper === 'UNKNOWN' || upper === 'UNLICENSED' || upper.startsWith('SEE LICENSE')
}

export function check(report: Readonly<Record<string, readonly Entry[]>>, allow: ReadonlySet<string> = new Set()): string[] {
  const problems: string[] = []
  for (const [license, entries] of Object.entries(report)) {
    for (const entry of entries) {
      if (allow.has(entry.name)) continue
      if (isCopyleft(license)) problems.push(`${entry.name}@${entry.versions.join(',')}: copyleft licence ${license}`)
      else if (isUnknown(license)) problems.push(`${entry.name}@${entry.versions.join(',')}: licence "${license}" needs review`)
    }
  }
  return problems.toSorted()
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const [command, ...prefix] = (process.env.PNPM ?? 'pnpm').split(' ')
  // --recursive covers every workspace package's dependencies (pg, mysql2, fast-check …), not only the root's.
  const output = execFileSync(command!, [...prefix, 'licenses', 'list', '--json', '--recursive'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' })
  const report = JSON.parse(output.slice(output.indexOf('{'))) as Record<string, Entry[]>
  // Workspace packages are ours ("SEE LICENSE IN LICENSE"), never third-party.
  const ours = new Set(Object.values(report).flat().map((entry) => entry.name).filter((name) => name.startsWith('@factoria-js/')))
  const problems = check(report, ours)
  const total = Object.values(report).reduce((sum, entries) => sum + entries.length, 0)
  if (problems.length > 0) {
    console.error(`Licence check failed (${problems.length} of ${total} packages):\n${problems.map((line) => `  - ${line}`).join('\n')}`)
    process.exitCode = 1
  } else {
    console.log(`Licence check passed: ${total} packages, no copyleft or unknown licences.`)
  }
}
