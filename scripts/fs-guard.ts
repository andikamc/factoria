/**
 * fs guard: every framework file imports the filesystem from `@factoria-js/support/fs` (and `/fs/promises`), not from
 * `node:fs`, `node:fs/promises`, `fs` or `fs/promises`. It fails (exit 1) and lists `file:line` for each direct import,
 * export, `require()` or dynamic `import()` of those specifiers in `.ts`, `.mjs` or `.js` files under each package's
 * `src` and `test` folders and under `scripts/`. Code inside template strings is not a statement and is ignored.
 *
 *   node scripts/fs-guard.ts          check the repository
 *
 * Files that CI runs before `pnpm install` may stay on `node:fs`: list them in ALLOW_LIST with the reason.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

/** Paths (relative to the repo root, forward slashes) that may import `node:fs` directly, with the reason. */
export const ALLOW_LIST: Readonly<Record<string, string>> = {
  'packages/support/test/fs.test.ts': 'compares the re-exports against node:fs itself',
  'scripts/affected-packages.ts': 'runs in the CI affected job, which has no pnpm install step',
  'scripts/build-llms-index.ts': 'runs in the CI checks job and by agents before pnpm install',
  'scripts/check-words.ts': 'the forbidden-word gate must scan git history without a dependency',
  'scripts/make-packages-public.ts': 'one-time maintenance helper, run by hand',
  'scripts/release-channel.ts': 'runs in publish.yml before pnpm install; also imported by release-publish.ts',
  'scripts/release-publish.ts': 'its --plan step runs in release.yml before pnpm install',
  'scripts/fs-guard.ts': 'the guard itself; it must run even when @factoria-js/support is broken',
}

const BANNED = new Set(['node:fs', 'node:fs/promises', 'fs', 'fs/promises'])
const SKIP_DIRS = new Set(['node_modules', 'dist', 'assets'])
const EXTENSIONS = ['.ts', '.mjs', '.js']

export interface FsImportFinding {
  readonly file: string
  readonly line: number
  readonly specifier: string
}

interface Token {
  readonly kind: 'word' | 'string' | 'punct'
  readonly text: string
  readonly line: number
}

/**
 * Tokenizes JavaScript/TypeScript just enough to find module specifiers: identifiers, string literals, punctuation.
 * Comments and template literal text are dropped, and template `${}` expressions are tokenized, so a `require('fs')`
 * inside a template's text is never a token.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  const braces: ('template' | 'block')[] = []
  let line = 1
  let i = 0
  const n = source.length
  const readTemplate = (): void => {
    // Reads template text until an unescaped backtick (end) or `${` (enter an expression).
    while (i < n) {
      const c = source[i]!
      if (c === '\\') {
        if (source[i + 1] === '\n') line++
        i += 2
        continue
      }
      if (c === '\n') line++
      if (c === '`') {
        i++
        return
      }
      if (c === '$' && source[i + 1] === '{') {
        i += 2
        braces.push('template')
        return
      }
      i++
    }
  }
  while (i < n) {
    const c = source[i]!
    if (c === '\n') {
      line++
      i++
    } else if (c === ' ' || c === '\t' || c === '\r') {
      i++
    } else if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      line += source.slice(i, stop).split('\n').length - 1
      i = stop
    } else if (c === '"' || c === "'") {
      let value = ''
      const start = line
      i++
      while (i < n && source[i] !== c && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < n) {
          value += source[i + 1]
          i += 2
        } else {
          value += source[i++]
        }
      }
      i++
      tokens.push({ kind: 'string', text: value, line: start })
    } else if (c === '`') {
      i++
      readTemplate()
    } else if (c === '}' && braces.at(-1) === 'template') {
      braces.pop()
      i++
      readTemplate()
    } else if (/[A-Za-z_$]/.test(c)) {
      const start = i
      while (i < n && /[A-Za-z0-9_$]/.test(source[i]!)) i++
      tokens.push({ kind: 'word', text: source.slice(start, i), line })
    } else if (/[0-9]/.test(c)) {
      while (i < n && /[0-9A-Za-z_.]/.test(source[i]!)) i++
    } else {
      if (c === '{') braces.push('block')
      if (c === '}') braces.pop()
      tokens.push({ kind: 'punct', text: c, line })
      i++
    }
  }
  return tokens
}

/**
 * Finds every banned import, export-from, `require('x')` and `import('x')` in one source text. Returns the line of the
 * string literal that names the module.
 */
export function findFsImports(source: string): { specifier: string; line: number }[] {
  const tokens = tokenize(source)
  const found: { specifier: string; line: number }[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    const next = tokens[index + 1]
    const after = tokens[index + 2]
    const isCall = next?.kind === 'punct' && next.text === '(' && after?.kind === 'string'
    if (token.kind === 'word' && (token.text === 'require' || token.text === 'import') && isCall && BANNED.has(after.text)) {
      found.push({ specifier: after.text, line: after.line })
      continue
    }
    // `import x from 'fs'`, `export * from 'fs'`, `export { a } from 'fs'`, `import 'fs'`: a `from` or import keyword
    // followed by the module string, at statement level.
    if (token.kind === 'word' && (token.text === 'from' || token.text === 'import') && next?.kind === 'string' && BANNED.has(next.text)) {
      if (token.text === 'import' && !isStatementStart(tokens, index)) continue
      found.push({ specifier: next.text, line: next.line })
    }
  }
  return found
}

/** `import` is a statement only at the start of a line-level statement, not `x.import` or `{ import: 1 }`. */
function isStatementStart(tokens: Token[], index: number): boolean {
  const previous = tokens[index - 1]
  if (previous === undefined) return true
  return previous.kind === 'punct' && (previous.text === ';' || previous.text === '}' || previous.text === '{' || previous.text === ')')
}

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) yield* sourceFiles(path)
    else if (EXTENSIONS.some((ext) => entry.endsWith(ext))) yield path
  }
}

/** The directories the guard covers, relative to the repo root. */
export function scopes(root: string): string[] {
  const dirs: string[] = []
  for (const pkg of readdirSync(join(root, 'packages'))) {
    for (const sub of ['src', 'test']) {
      const path = join(root, 'packages', pkg, sub)
      try {
        if (statSync(path).isDirectory()) dirs.push(path)
      } catch {
        // Package without that folder.
      }
    }
  }
  dirs.push(join(root, 'scripts'))
  return dirs
}

/** Scans the repo (or a fixture root) and returns every banned import not in the allow list. */
export function scan(root: string, dirs: readonly string[] = scopes(root)): FsImportFinding[] {
  const findings: FsImportFinding[] = []
  for (const dir of dirs) {
    for (const file of sourceFiles(dir)) {
      const rel = relative(root, file).split(sep).join('/')
      if (rel.startsWith('packages/support/src/')) continue
      if (ALLOW_LIST[rel] !== undefined) continue
      for (const hit of findFsImports(readFileSync(file, 'utf8'))) {
        findings.push({ file: rel, line: hit.line, specifier: hit.specifier })
      }
    }
  }
  return findings
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..')
  const findings = scan(root)
  if (findings.length > 0) {
    console.error(`fs guard: ${findings.length} direct node:fs import(s). Import from @factoria-js/support/fs (or /fs/promises) instead:`)
    for (const finding of findings) console.error(`  - ${finding.file}:${finding.line} ${finding.specifier}`)
    process.exit(1)
  }
  console.log('fs guard OK: no direct node:fs imports.')
}
