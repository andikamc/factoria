/**
 * Copies the user guides (`docs/guide`, `docs/how-to`, `docs/tutorial`) into `packages/console/guides/`, which
 * ships in the package, so `fct docs` answers "how do I…" questions inside an installed app, offline, for the
 * installed version. Links that point outside the guides (a package README, a design page, an ADR) are
 * rewritten to the docs site, because those files are not next to the copy.
 *
 * The copy is committed, like `examples/api`, and `scripts/sync-guides.test.ts` fails when it drifts.
 *   node scripts/sync-guides.ts          rewrite the copy
 *   node scripts/sync-guides.ts --check  exit 1 when the copy is out of date
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
export const SECTIONS = ['guide', 'how-to', 'tutorial'] as const
export const TARGET = join(root, 'packages', 'console', 'guides')
const SITE = 'https://docs.factoria.id'
/** Maintainer-only pages: how the framework itself is released is no help inside an app. */
const SKIP = new Set(['how-to/release.md'])

/** One guide as it ships: links that leave the guides become absolute links to the docs site. */
export function shippedGuide(section: string, markdown: string): string {
  const header = `<!-- Copied from docs/${section}/ by scripts/sync-guides.ts. Edit the original, then run it. -->\n`
  const body = markdown.replace(/\]\(([^)\s]+)\)/g, (match, target: string) => {
    if (/^(https?:|mailto:|#)/.test(target)) return match
    const [path, anchor] = target.split('#') as [string, string | undefined]
    const hash = anchor === undefined ? '' : `#${anchor}`
    // ../how-to/x.md from guide/ stays inside the shipped guides; keep it relative.
    const sibling = /^\.\.\/(guide|how-to|tutorial)\/([\w.-]+\.md)$/.exec(path) ?? /^\.\/([\w.-]+\.md)$/.exec(path)
    if (sibling !== null) return match
    const pkg = /^\.\.\/\.\.\/packages\/([\w-]+)\/README\.md$/.exec(path)
    if (pkg !== null) return `](${SITE}/packages/${pkg[1]}${hash})`
    const doc = /^\.\.\/(design|adr)\/([\w.-]+)\.md$/.exec(path)
    if (doc !== null) return `](${SITE}/${doc[1]}/${doc[2]}${hash})`
    // Anything else in the repository (.changeset/README.md, a script) has no page for app developers.
    return `](${SITE}${hash})`
  })
  return header + body
}

/** The files the package should hold: `section/name.md` → content. */
export function expectedGuides(): Map<string, string> {
  const files = new Map<string, string>()
  for (const section of SECTIONS) {
    const dir = join(root, 'docs', section)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.md')).toSorted()) {
      const key = `${section}/${name}`
      if (SKIP.has(key)) continue
      files.set(key, shippedGuide(section, readFileSync(join(dir, name), 'utf8')))
    }
  }
  return files
}

/** What the package holds now. */
export function currentGuides(): Map<string, string> {
  const files = new Map<string, string>()
  for (const section of SECTIONS) {
    const dir = join(TARGET, section)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.md'))) files.set(`${section}/${name}`, readFileSync(join(dir, name), 'utf8'))
  }
  return files
}

if (import.meta.main) {
  const expected = expectedGuides()
  if (process.argv.includes('--check')) {
    const current = currentGuides()
    const stale = [...new Set([...expected.keys(), ...current.keys()])].filter((key) => expected.get(key) !== current.get(key))
    if (stale.length > 0) {
      console.error(`packages/console/guides is out of date (${stale.join(', ')}). Run: node scripts/sync-guides.ts`)
      process.exit(1)
    }
    console.log(`Guides in sync: ${expected.size} pages.`)
  } else {
    rmSync(TARGET, { recursive: true, force: true })
    for (const [key, content] of expected) {
      mkdirSync(join(TARGET, key, '..'), { recursive: true })
      writeFileSync(join(TARGET, key), content)
    }
    console.log(`Wrote ${expected.size} guides to packages/console/guides.`)
  }
}
