/**
 * Offline docs index for AI agents (design §9): `llms.txt` (links to every doc and package), `llms/catalog.json`
 * (the same as data) and `llms/<dir>.md` per package (its README, then its public entry point).
 *
 *   node scripts/build-llms-index.ts           # write the files
 *   node scripts/build-llms-index.ts --check   # fail when the committed files are out of date (CI)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

interface Manifest {
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly private?: boolean
}

interface PackageEntry {
  readonly dir: string
  readonly name: string
  readonly version: string
  readonly description: string
  readonly doc: string
}

interface DocEntry {
  readonly title: string
  readonly path: string
}

const titleOf = (markdown: string, fallback: string): string => /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? fallback
const read = (path: string): string => readFileSync(join(root, path), 'utf8')
const REPO_BLOB = 'https://github.com/andikamc/factoria/blob/main'

/**
 * A package README copied into `llms/<dir>.md` sits one folder away from the original, so its relative links
 * would point at the wrong place. Each one is rewritten to the file's absolute URL in the repository.
 */
function absoluteLinks(markdown: string, fromDir: string): string {
  // Code blocks are left alone: `t[column.type](column.name)` is code, not a link.
  return markdown
    .split(/(^```[\s\S]*?^```)/m)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(/\]\(((?!https?:|mailto:|#)[^)\s#]+)(#[^)\s]*)?\)/g, (_match, target: string, hash: string | undefined) => {
            const resolved = posix.normalize(posix.join(fromDir, target)).replace(/\/$/, '')
            return `](${REPO_BLOB}/${resolved}${hash ?? ''})`
          }),
    )
    .join('')
}

function docsUnder(dir: string): DocEntry[] {
  if (!existsSync(join(root, dir))) return []
  const out: DocEntry[] = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
    const path = posix.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...docsUnder(path))
    else if (entry.name.endsWith('.md')) out.push({ title: titleOf(read(path), entry.name), path })
  }
  return out
}

/** Every file the index consists of, path → content. */
export function buildIndex(): Map<string, string> {
  const files = new Map<string, string>()
  const rootManifest = JSON.parse(read('package.json')) as Manifest
  const docs = docsUnder('docs')
  const packages: PackageEntry[] = []
  for (const dir of readdirSync(join(root, 'packages')).toSorted()) {
    const manifestPath = posix.join('packages', dir, 'package.json')
    if (!existsSync(join(root, manifestPath))) continue
    const manifest = JSON.parse(read(manifestPath)) as Manifest
    if (manifest.name === undefined || manifest.private === true) continue
    const entry: PackageEntry = { dir, name: manifest.name, version: manifest.version ?? '0.0.0', description: manifest.description ?? '', doc: `llms/${dir}.md` }
    packages.push(entry)
    const readme = posix.join('packages', dir, 'README.md')
    const index = posix.join('packages', dir, 'src', 'index.ts')
    const lines = [`# ${entry.name}`, '', `- **Version**: \`${entry.version}\``, `- **Directory**: \`packages/${dir}\``]
    if (entry.description !== '') lines.push(`- **Description**: ${entry.description}`)
    if (existsSync(join(root, readme))) lines.push('', '## README', '', absoluteLinks(read(readme).trim(), posix.join('packages', dir)))
    if (existsSync(join(root, index))) lines.push('', '## Public entry point', '', `\`${index}\``, '', '```ts', read(index).trim(), '```')
    files.set(entry.doc, `${lines.join('\n')}\n`)
  }
  const llms = [
    `# ${titleOf(read('README.md'), 'Factoria')}`,
    '',
    '> A TypeScript backend and AI-gateway framework for Node.js 26: explicit IoC, no decorators, every subsystem behind a driver contract.',
    '',
    '## Docs',
    '',
    '- [README](README.md): overview, packages and repository layout',
    ...docs.map((doc) => `- [${doc.title}](${doc.path})`),
    '',
    '## Packages',
    '',
    ...packages.map((pkg) => `- [${pkg.name}](${pkg.doc})${pkg.description === '' ? '' : `: ${pkg.description}`}`),
    '',
  ]
  files.set('llms.txt', llms.join('\n'))
  files.set('llms/catalog.json', `${JSON.stringify({ name: rootManifest.name ?? 'factoria', version: rootManifest.version ?? '0.0.0', docs, packages }, null, 2)}\n`)
  return files
}

if (import.meta.main) {
  const files = buildIndex()
  const packages = [...files.keys()].filter((path) => path.startsWith('llms/') && path.endsWith('.md')).length
  if (process.argv.includes('--check')) {
    const stale = [...files].filter(([path, content]) => !existsSync(join(root, path)) || readFileSync(join(root, path), 'utf8') !== content).map(([path]) => path)
    const extra = existsSync(join(root, 'llms')) ? readdirSync(join(root, 'llms')).map((name) => `llms/${name}`).filter((path) => !files.has(path)) : []
    if (stale.length + extra.length > 0) {
      console.error(`[build:llms] out of date; run pnpm build:llms\n${[...stale, ...extra.map((path) => `${path} (no longer generated)`)].map((path) => `  - ${path}`).join('\n')}`)
      process.exitCode = 1
    } else {
      console.log(`[build:llms] up to date: ${packages} packages`)
    }
  } else {
    rmSync(join(root, 'llms'), { recursive: true, force: true })
    mkdirSync(join(root, 'llms'), { recursive: true })
    for (const [path, content] of files) writeFileSync(join(root, path), content)
    console.log(`[build:llms] wrote llms.txt, llms/catalog.json and ${packages} package docs`)
  }
}
