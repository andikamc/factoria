/**
 * Doc-comment ratchet: agents read the framework through `fct docs`, which shows an export's doc comment, so an
 * export without one is a question the docs cannot answer. This counts, per package, the exports whose
 * declaration has no doc comment of its own and no documented member (an interface whose fields are all
 * documented counts as documented), and fails when any package has more than its recorded baseline.
 *
 * The baseline only goes down: write doc comments, then lower it.
 *   node scripts/doc-coverage.ts           check against scripts/doc-coverage.json
 *   node scripts/doc-coverage.ts --update  record the current counts (refused when one would rise)
 */
import { readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'
import { buildDocsIndex } from '../packages/console/src/docs/index.ts'
import type { DocEntry } from '../packages/console/src/docs/index.ts'

const root = resolve(import.meta.dirname, '..')
const BASELINE = join(import.meta.dirname, 'doc-coverage.json')

/** An export is documented when it has a doc comment, or (for an interface or type) at least one documented member. */
export function isDocumented(entry: DocEntry): boolean {
  if (!entry.text.startsWith('```')) return true
  return /\n\s+\/\*\*/.test(entry.text)
}

/** Undocumented exports per package, from the workspace packages (as linked under packages/console). */
export function measure(): Record<string, string[]> {
  const index = buildDocsIndex({ root: join(root, 'packages', 'console') })
  const result: Record<string, string[]> = {}
  for (const entry of index.entries) {
    if (entry.kind !== 'api') continue
    const name = entry.package.replace('@factoria-js/', '')
    result[name] ??= []
    if (!isDocumented(entry)) result[name].push(entry.title)
  }
  for (const list of Object.values(result)) list.sort()
  return Object.fromEntries(Object.entries(result).toSorted(([a], [b]) => a.localeCompare(b)))
}

if (import.meta.main) {
  const current = measure()
  const counts = Object.fromEntries(Object.entries(current).map(([name, list]) => [name, list.length]))
  let baseline: Record<string, number> = {}
  try {
    baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Record<string, number>
  } catch {
    // No baseline yet: --update writes the first one.
  }
  const rising = Object.entries(counts).filter(([name, count]) => count > (baseline[name] ?? 0))
  if (process.argv.includes('--update')) {
    if (rising.length > 0 && Object.keys(baseline).length > 0) {
      console.error(`Refusing to raise the baseline: ${rising.map(([name, count]) => `${name} ${baseline[name] ?? 0} → ${count}`).join(', ')}. Document the new exports instead.`)
      process.exit(1)
    }
    writeFileSync(BASELINE, `${JSON.stringify(counts, null, 2)}\n`)
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
    console.log(`Baseline written: ${total} undocumented exports across ${Object.keys(counts).length} packages.`)
  } else if (rising.length > 0) {
    for (const [name, count] of rising) {
      const fresh = current[name]!.slice(0, 20)
      console.error(`@factoria-js/${name}: ${count} undocumented exports, baseline ${baseline[name] ?? 0}. Add a /** doc comment */ to the new ones: ${fresh.join(', ')}${current[name]!.length > 20 ? ', …' : ''}`)
    }
    console.error('Every export is what `fct docs --api` shows agents; one without a doc comment shows only its signature.')
    process.exit(1)
  } else {
    const lower = Object.entries(counts).filter(([name, count]) => count < (baseline[name] ?? 0))
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
    console.log(`Doc coverage OK: ${total} undocumented exports, none above the baseline.${lower.length > 0 ? ` Lower it with --update (${lower.map(([name]) => name).join(', ')} improved).` : ''}`)
  }
}
