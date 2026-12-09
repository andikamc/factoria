/**
 * The docs index: everything an agent should read before the framework's code, built from the
 * `@factoria-js/*` packages installed in the project, so it always matches the installed version.
 *
 * Sources, per package: its README split by heading (the examples in it are type-checked in the
 * framework's CI), and every exported symbol of its declaration files with its signature and doc
 * comment. Plus every `FCT_E…` error code with its fix, and every `fct` command.
 *
 * Search is BM25 over title, symbol names and text, with no dependency: a project has tens of
 * packages and a few thousand entries, which a linear scan answers in milliseconds.
 */
import { existsSync, readdirSync, readFileSync, statSync } from '@factoria-js/support/fs'
import { join, resolve } from 'node:path'

export type DocKind = 'guide' | 'api' | 'error' | 'command'

export interface DocEntry {
  /** Stable id: `<package>#<slug>` for a section, `<package>:<Symbol>` for an export, `FCT_E070` for an error. */
  readonly id: string
  readonly kind: DocKind
  readonly package: string
  readonly version: string
  /** Section heading path, symbol name, error code or command name. */
  readonly title: string
  /** The text an agent reads: section prose with its code blocks, or a declaration with its doc comment. */
  readonly text: string
  /** Where it came from, relative to the project, for a human to open. */
  readonly source: string
}

export interface DocsIndex {
  readonly entries: readonly DocEntry[]
  readonly packages: readonly { readonly name: string; readonly version: string }[]
  search(query: string, options?: { readonly package?: string; readonly kind?: DocKind; readonly limit?: number }): readonly DocHit[]
  get(id: string): DocEntry | undefined
  /** Every export named `symbol` (exact, then case-insensitive). */
  lookup(symbol: string, packageName?: string): readonly DocEntry[]
}

export interface DocHit {
  readonly entry: DocEntry
  readonly score: number
}

export interface ErrorCodeLike {
  readonly title: string
  readonly status?: number
  readonly description: string
  readonly fix: string
}

export interface CommandLike {
  readonly name: string
  readonly description: string
  readonly flags?: Readonly<Record<string, { readonly description?: string; readonly type?: string }>>
}

export interface BuildOptions {
  /** The project root: `node_modules/@factoria-js/*` is read from here and its parents. */
  readonly root: string
  /** The framework's error registry (`ERROR_CODES` from `@factoria-js/core`). */
  readonly errors?: Readonly<Record<string, ErrorCodeLike>>
  /** The CLI's commands, so `fct` usage is searchable too. */
  readonly commands?: readonly CommandLike[]
}

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

// ── README → sections ─────────────────────────────────────────────────────────────────────────────

/**
 * Splits markdown into one entry per `##`/`###` heading. A heading inside a fenced code block is not a
 * heading. The package title (`#`) and its intro become the package's overview entry.
 */
export function readmeSections(markdown: string): { readonly title: string; readonly text: string }[] {
  const sections: { title: string[]; lines: string[] }[] = [{ title: ['Overview'], lines: [] }]
  let fence: string | undefined
  let trail: string[] = []
  for (const line of markdown.split('\n')) {
    const fenceMatch = /^(```|~~~)/.exec(line.trim())
    if (fenceMatch !== null) fence = fence === undefined ? fenceMatch[1] : line.trim().startsWith(fence) ? undefined : fence
    const heading = fence === undefined ? /^(#{1,4})\s+(.*)$/.exec(line) : null
    if (heading !== null) {
      const level = heading[1]!.length
      const text = heading[2]!.trim()
      if (level === 1) continue // the package name; its intro stays in Overview
      trail = [...trail.slice(0, level - 2), text]
      sections.push({ title: [...trail], lines: [] })
      continue
    }
    sections.at(-1)!.lines.push(line)
  }
  return sections
    .map((section) => ({ title: section.title.join(' › '), text: section.lines.join('\n').replace(/<!--[^>]*-->\n?/g, '').trim() }))
    .filter((section) => section.text !== '')
}

// ── declaration files → exports ──────────────────────────────────────────────────────────────────

export interface ExportedSymbol {
  readonly name: string
  readonly kind: 'function' | 'class' | 'interface' | 'type' | 'const' | 'enum'
  /** The declaration as written, without bodies. */
  readonly declaration: string
  /** The doc comment, cleaned of `*` gutters. */
  readonly doc: string
}

const cleanDoc = (comment: string): string =>
  comment
    .replace(/^\/\*\*\s?/, '')
    .replace(/\s*\*\/$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, ''))
    .join('\n')
    .trim()

/** The text from `start` up to the matching close of the first `{` (or to `;` when there is none at top level). */
function declarationAt(source: string, start: number): { readonly text: string; readonly end: number } {
  let depth = 0
  let angle = 0
  let paren = 0
  let quote = ''
  for (let index = start; index < source.length; index++) {
    const char = source[index]!
    if (quote !== '') {
      if (char === '\\') index++
      else if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'" || char === '`') quote = char
    else if (char === '(') paren++
    else if (char === ')') paren--
    else if (char === '<') angle++
    else if (char === '>' && source[index - 1] !== '=') angle = Math.max(0, angle - 1)
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0 && paren === 0) {
        // `type X = { … }` and `interface X { … }` end here, unless more of a type follows (` & …`, `[]`).
        const rest = source.slice(index + 1).match(/^\s*([;&|[]|extends\b)?/)
        if (rest?.[1] === undefined || rest[1] === ';') return { text: source.slice(start, index + 1), end: index + 1 }
      }
    } else if (char === ';' && depth === 0 && paren === 0 && angle === 0) return { text: source.slice(start, index), end: index + 1 }
    else if (char === '\n' && depth === 0 && paren === 0 && angle === 0 && /^\s*(export\s|declare\s|\/\*\*|$)/.test(source.slice(index + 1, index + 40))) {
      return { text: source.slice(start, index), end: index + 1 }
    }
  }
  return { text: source.slice(start), end: source.length }
}

/** Drops function and method bodies from a `.ts` source declaration, keeping the signature. */
function signatureOnly(text: string, kind: ExportedSymbol['kind']): string {
  if (kind !== 'function' && kind !== 'const') return text.trim()
  // A source file: `export function f(a): R { … }` keeps everything before the body's `{`.
  let depth = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '(' || char === '<' || char === '[') depth++
    else if (char === ')' || char === '>' || char === ']') depth--
    else if (char === '{' && depth === 0 && kind === 'function') return text.slice(0, index).trim()
    else if (char === '=' && depth === 0 && kind === 'const' && text[index + 1] !== '>') {
      const head = text.slice(0, index).trim()
      return /:\s*\S/.test(head) ? head : `${head} = …`
    }
  }
  return text.trim()
}

/**
 * Every top-level `export` declaration of a TypeScript source or declaration file, with its doc comment.
 * A light reader, not a compiler: it finds `export function|class|interface|type|const|enum` at the top
 * level and keeps the signature; re-exports (`export { … } from`) are followed by the caller.
 */
export function exportedSymbols(source: string): ExportedSymbol[] {
  const symbols: ExportedSymbol[] = []
  const pattern = /(\/\*\*(?:[^*]|\*(?!\/))*\*\/\s*)?^export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|const|let|enum)\s+([A-Za-z_$][\w$]*)/gm
  for (const match of source.matchAll(pattern)) {
    const keyword = match[2]!
    const kind: ExportedSymbol['kind'] = keyword.startsWith('function') ? 'function' : keyword === 'let' ? 'const' : (keyword as ExportedSymbol['kind'])
    const start = match.index! + (match[1]?.length ?? 0)
    const { text } = declarationAt(source, start)
    const declaration = signatureOnly(text, kind).replace(/\n{3,}/g, '\n\n')
    symbols.push({ name: match[3]!, kind, declaration: declaration.length > 4000 ? `${declaration.slice(0, 4000)}\n…` : declaration, doc: match[1] === undefined ? '' : cleanDoc(match[1].trim()) })
  }
  return symbols
}

/** The modules a package's `index` re-exports from (`export … from './x.ts'`), relative to that file. */
function reexportedModules(source: string): string[] {
  return [...source.matchAll(/^export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"](\.[^'"]+)['"]/gm)].map((match) => match[1]!)
}

/** Names a module re-exports with `export { a, b as c } from`: only those are public from that file. */
function reexportedNames(source: string, module: string): Set<string> | 'all' {
  const names = new Set<string>()
  for (const match of source.matchAll(/^export\s+(type\s+)?(\*|\{([^}]*)\})\s+from\s+['"]([^'"]+)['"]/gm)) {
    if (match[4] !== module) continue
    if (match[2] === '*') return 'all'
    for (const part of match[3]!.split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim()
      if (name !== '') names.add(name)
    }
  }
  return names
}

const DECLARATION_EXTENSIONS = ['.d.ts', '.ts']

/** Resolves `./x.ts` or `./x.js` from a declaration or source file to the file that exists. */
function resolveModule(fromFile: string, specifier: string): string | undefined {
  const base = resolve(fromFile, '..', specifier.replace(/\.(ts|js|mts|mjs)$/, ''))
  for (const extension of DECLARATION_EXTENSIONS) if (existsSync(`${base}${extension}`)) return `${base}${extension}`
  for (const extension of DECLARATION_EXTENSIONS) if (existsSync(join(base, `index${extension}`))) return join(base, `index${extension}`)
  return undefined
}

/** The public exports of a package: its entry file's own exports plus what it re-exports, one level deep at a time. */
export function packageExports(entryFile: string): ExportedSymbol[] {
  const seen = new Set<string>()
  const byName = new Map<string, ExportedSymbol>()
  const visit = (file: string, allowed: Set<string> | 'all', depth: number): void => {
    const key = `${file}|${allowed === 'all' ? '*' : [...allowed].toSorted().join(',')}`
    if (seen.has(key) || depth > 6) return
    seen.add(key)
    const source = readFileSync(file, 'utf8')
    for (const symbol of exportedSymbols(source)) {
      if (allowed !== 'all' && !allowed.has(symbol.name)) continue
      // A doc comment on any declaration wins over a bare one (an overload list or a later redeclaration).
      const existing = byName.get(symbol.name)
      if (existing === undefined || (existing.doc === '' && symbol.doc !== '')) byName.set(symbol.name, symbol)
    }
    for (const specifier of reexportedModules(source)) {
      const target = resolveModule(file, specifier)
      if (target === undefined) continue
      const names = reexportedNames(source, specifier)
      visit(target, allowed === 'all' ? names : names === 'all' ? allowed : new Set([...names].filter((name) => allowed.has(name))), depth + 1)
    }
  }
  visit(entryFile, 'all', 0)
  return [...byName.values()]
}

// ── packages on disk ─────────────────────────────────────────────────────────────────────────────

interface PackageOnDisk {
  readonly name: string
  readonly version: string
  readonly dir: string
  /** Declaration or source entry files, one per public subpath. */
  readonly entries: readonly string[]
}

/** Every `@factoria-js/*` package reachable from `root` (its `node_modules`, then each parent's). */
export function installedPackages(root: string): PackageOnDisk[] {
  const found = new Map<string, PackageOnDisk>()
  let dir = resolve(root)
  for (;;) {
    const scope = join(dir, 'node_modules', '@factoria-js')
    if (existsSync(scope)) {
      for (const name of readdirSync(scope)) {
        const packageDir = join(scope, name)
        const manifestPath = join(packageDir, 'package.json')
        if (found.has(name) || !existsSync(manifestPath)) continue
        let manifest: { version?: string; exports?: Record<string, unknown> }
        try {
          manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest
        } catch {
          continue
        }
        const entries: string[] = []
        for (const target of Object.values(manifest.exports ?? {})) {
          const types = typeof target === 'object' && target !== null ? (target as { types?: string }).types : undefined
          if (typeof types === 'string' && existsSync(join(packageDir, types))) entries.push(join(packageDir, types))
        }
        found.set(name, { name: `@factoria-js/${name}`, version: manifest.version ?? '0.0.0', dir: packageDir, entries })
      }
    }
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  return [...found.values()].toSorted((a, b) => a.name.localeCompare(b.name))
}

// ── search ───────────────────────────────────────────────────────────────────────────────────────

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'it', 'for', 'on', 'with', 'as', 'by', 'be', 'at', 'this', 'that', 'how', 'do', 'i', 'what', 'when', 'from'])

/** Lower-case words, with camelCase and snake_case split so `putFile` matches "put file". */
export function tokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOP.has(token))
}

interface Indexed {
  readonly entry: DocEntry
  readonly terms: Map<string, number>
  readonly length: number
  readonly titleTerms: Set<string>
}

function createIndex(entries: readonly DocEntry[], packages: readonly { name: string; version: string }[]): DocsIndex {
  const indexed: Indexed[] = entries.map((entry) => {
    const titleTerms = new Set(tokens(entry.title))
    const terms = new Map<string, number>()
    for (const term of [...tokens(entry.title), ...tokens(entry.title), ...tokens(entry.text)]) terms.set(term, (terms.get(term) ?? 0) + 1)
    let length = 0
    for (const count of terms.values()) length += count
    return { entry, terms, length, titleTerms }
  })
  const documentFrequency = new Map<string, number>()
  for (const item of indexed) for (const term of item.terms.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)
  const averageLength = indexed.reduce((sum, item) => sum + item.length, 0) / Math.max(1, indexed.length)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const k1 = 1.2
  const b = 0.75

  return {
    entries,
    packages,
    get: (id) => byId.get(id),
    lookup(symbol, packageName) {
      const wanted = symbol.replace(/\(\)$/, '').trim()
      const apis = entries.filter((entry) => entry.kind === 'api' && (packageName === undefined || entry.package === packageName || entry.package === `@factoria-js/${packageName}`))
      const exact = apis.filter((entry) => entry.title === wanted)
      if (exact.length > 0) return exact
      const folded = apis.filter((entry) => entry.title.toLowerCase() === wanted.toLowerCase())
      if (folded.length > 0) return folded
      // A method or property (`putFile` of `Disk`): the interfaces and classes that declare a member by that name.
      const member = new RegExp(`^\\s+(?:readonly\\s+|static\\s+|async\\s+)*${wanted.replace(/[^\w$]/g, '')}\\??\\s*[(:<]`, 'm')
      return wanted === '' ? [] : apis.filter((entry) => member.test(entry.text))
    },
    search(query, options = {}) {
      const queryTerms = [...new Set(tokens(query))]
      if (queryTerms.length === 0) return []
      const scope = options.package === undefined ? undefined : options.package.startsWith('@factoria-js/') ? options.package : `@factoria-js/${options.package}`
      const code = /^FCT_E\d{3}$/i.exec(query.trim())
      const hits: DocHit[] = []
      for (const item of indexed) {
        if (scope !== undefined && item.entry.package !== scope) continue
        if (options.kind !== undefined && item.entry.kind !== options.kind) continue
        let score = 0
        let matched = 0
        for (const term of queryTerms) {
          const frequency = item.terms.get(term)
          if (frequency === undefined) continue
          matched++
          const df = documentFrequency.get(term) ?? 0
          const idf = Math.log(1 + (indexed.length - df + 0.5) / (df + 0.5))
          score += idf * ((frequency * (k1 + 1)) / (frequency + k1 * (1 - b + (b * item.length) / averageLength)))
          if (item.titleTerms.has(term)) score += idf * 0.5
        }
        if (score === 0) continue
        // Entries matching every word of a multi-word query rank above ones matching a few rare words.
        score *= 0.5 + (0.5 * matched) / queryTerms.length
        if (code !== null && item.entry.id === code[0]!.toUpperCase()) score += 100
        if (item.entry.kind === 'api' && queryTerms.length === 1 && item.entry.title.toLowerCase() === queryTerms[0]) score += 10
        hits.push({ entry: item.entry, score })
      }
      return hits.toSorted((left, right) => right.score - left.score).slice(0, Math.max(1, options.limit ?? 8))
    },
  }
}

/** Builds the index for the project at `root`. Missing packages, READMEs or declarations are skipped, never fatal. */
export function buildDocsIndex(options: BuildOptions): DocsIndex {
  const root = resolve(options.root)
  const entries: DocEntry[] = []
  const packages = installedPackages(root)
  const relativeTo = (file: string): string => (file.startsWith(root) ? file.slice(root.length + 1) : file)
  for (const pkg of packages) {
    const readme = join(pkg.dir, 'README.md')
    if (existsSync(readme)) {
      const seen = new Map<string, number>()
      for (const section of readmeSections(readFileSync(readme, 'utf8'))) {
        let key = slug(section.title) || 'overview'
        const count = seen.get(key) ?? 0
        seen.set(key, count + 1)
        if (count > 0) key = `${key}-${count + 1}`
        entries.push({ id: `${pkg.name}#${key}`, kind: 'guide', package: pkg.name, version: pkg.version, title: section.title, text: section.text, source: relativeTo(readme) })
      }
    }
    const symbols = new Map<string, { symbol: ExportedSymbol; file: string }>()
    for (const entry of pkg.entries) {
      try {
        for (const symbol of packageExports(entry)) if (!symbols.has(symbol.name)) symbols.set(symbol.name, { symbol, file: entry })
      } catch {
        // An unreadable declaration file leaves that package without API entries; its README still answers.
      }
    }
    for (const { symbol, file } of symbols.values()) {
      const text = `${symbol.doc === '' ? '' : `${symbol.doc}\n\n`}\`\`\`ts\n${symbol.declaration}\n\`\`\``
      entries.push({ id: `${pkg.name}:${symbol.name}`, kind: 'api', package: pkg.name, version: pkg.version, title: symbol.name, text, source: relativeTo(file) })
    }
  }
  // The user guides ship in @factoria-js/console (`guides/<section>/<page>.md`): getting started, how-tos, the tutorial.
  const consoleDir = packages.find((pkg) => pkg.name === '@factoria-js/console')
  if (consoleDir !== undefined) {
    for (const section of ['guide', 'how-to', 'tutorial']) {
      const dir = join(consoleDir.dir, 'guides', section)
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.md')).toSorted()) {
        const file = join(dir, name)
        const page = name.replace(/\.md$/, '')
        const markdown = readFileSync(file, 'utf8').replace(/^<!--[^>]*-->\n/, '')
        const pageTitle = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? page
        const seen = new Map<string, number>()
        for (const part of readmeSections(markdown)) {
          let key = slug(part.title) || 'overview'
          const count = seen.get(key) ?? 0
          seen.set(key, count + 1)
          if (count > 0) key = `${key}-${count + 1}`
          entries.push({
            id: `${section}/${page}#${key}`,
            kind: 'guide',
            package: '@factoria-js/console',
            version: consoleDir.version,
            title: part.title === 'Overview' ? pageTitle : `${pageTitle} › ${part.title}`,
            text: part.text,
            source: relativeTo(file),
          })
        }
      }
    }
  }
  const core = packages.find((pkg) => pkg.name === '@factoria-js/core')
  for (const [code, info] of Object.entries(options.errors ?? {})) {
    entries.push({
      id: code,
      kind: 'error',
      package: '@factoria-js/core',
      version: core?.version ?? '0.0.0',
      title: `${code} ${info.title}`,
      text: `${info.description}\n\nFix: ${info.fix}${info.status === undefined ? '' : `\n\nHTTP status: ${info.status}`}`,
      source: 'npx fct explain',
    })
  }
  const consolePackage = packages.find((pkg) => pkg.name === '@factoria-js/console')
  for (const command of options.commands ?? []) {
    const flags = Object.entries(command.flags ?? {}).map(([flag, spec]) => `  --${flag}${spec.description === undefined ? '' : `: ${spec.description}`}`)
    entries.push({
      id: `fct ${command.name}`,
      kind: 'command',
      package: '@factoria-js/console',
      version: consolePackage?.version ?? '0.0.0',
      title: `fct ${command.name}`,
      text: `${command.description}${flags.length === 0 ? '' : `\n\nFlags:\n${flags.join('\n')}`}`,
      source: `npx fct ${command.name} --help`,
    })
  }
  return createIndex(entries, packages.map((pkg) => ({ name: pkg.name, version: pkg.version })))
}

/** Whether `path` is a file inside an installed `@factoria-js/*` package (what the guard hook protects). */
export function isFrameworkSource(path: string): boolean {
  const normalized = path.replaceAll('\\', '/')
  return /(^|\/)node_modules\/(\.pnpm\/@factoria-js\+[^/]+\/node_modules\/)?@factoria-js\//.test(normalized)
}

/** Modified time of the newest installed package manifest, so a cache can tell when to rebuild. */
export function installedStamp(root: string): number {
  let newest = 0
  for (const pkg of installedPackages(root)) {
    try {
      newest = Math.max(newest, statSync(join(pkg.dir, 'package.json')).mtimeMs)
    } catch {
      // ignore
    }
  }
  return newest
}
