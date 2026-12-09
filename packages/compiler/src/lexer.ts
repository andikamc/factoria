/**
 * A JS/TS lexical scanner, just deep enough to find module specifiers. Comments, string literals, template text and
 * regex literals are skipped, so only real `import`, `export ... from` and `import()` specifiers are reported.
 */
import { dirname, join, normalize } from 'node:path'
import { existsSync } from '@factoria-js/support/fs'
import { createDiagnostic } from './diagnostics.ts'
import type { CompilerDiagnostic } from './contracts.ts'

/** A module specifier found by `scanModuleSpecifiers`, with the quote style and the span of its text. */
export interface ModuleSpecifier {
  readonly specifier: string
  readonly kind: 'import' | 'export' | 'dynamic'
  readonly quote: "'" | '"'
  /** Offset of the first character inside the quotes. */
  readonly start: number
  /** Offset just past the last character inside the quotes. */
  readonly end: number
  readonly line: number
  readonly column: number
}

type TokenKind = 'word' | 'string' | 'number' | 'punct' | 'regex' | 'template'

/** One lexical token of a JS/TS source: its kind, its exact text and its position. */
export interface Token {
  readonly kind: TokenKind
  readonly text: string
  readonly start: number
  readonly end: number
  readonly line: number
  readonly column: number
}

/** Keywords after which a `/` starts a regex literal rather than a division. */
const REGEX_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'new', 'else', 'do', 'instanceof'])
/** Punctuators after which a `/` starts a regex literal. `)`, `]`, `}` are excluded: they end an expression. */
const REGEX_PUNCTUATORS = new Set(['(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>', '=>'])
/** Module specifiers that are relative to the importing file. */
const RELATIVE = /^\.{1,2}\//

const SPACE = /[ \t\r\f\v\u00a0\ufeff]/
const IDENT_START = /[A-Za-z_$\u0080-\uffff]/
const IDENT_PART = /[A-Za-z0-9_$\u0080-\uffff]/
const DIGIT = /[0-9]/

/** `true` when a `/` after this token begins a regex literal. */
function regexAllowedAfter(previous: Token | undefined): boolean {
  if (previous === undefined) return true
  if (previous.kind === 'word') return REGEX_KEYWORDS.has(previous.text)
  if (previous.kind === 'punct') return REGEX_PUNCTUATORS.has(previous.text)
  return false
}

/**
 * Splits `source` into tokens. Comments and whitespace are dropped; a template literal is emitted as its opening
 * backtick and its `${` expressions are tokenized as code, so an import inside `${...}` is still seen.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  // One entry per open `{` of the code: `true` when it closes a template `${`.
  const braces: boolean[] = []
  let i = 0
  let line = 1
  let lineStart = 0
  const n = source.length

  const push = (kind: TokenKind, start: number, end: number): void => {
    tokens.push({ kind, text: source.slice(start, end), start, end, line, column: start - lineStart + 1 })
  }

  // Reads template text from `i` (just after a backtick or a closing `}` of `${`). Stops after the closing backtick, or
  // after `${` with that brace pushed on `braces`.
  const readTemplateText = (): void => {
    while (i < n) {
      const c = source[i]!
      if (c === '\\') {
        if (source[i + 1] === '\n') {
          line++
          lineStart = i + 2
        }
        i += 2
        continue
      }
      if (c === '\n') {
        line++
        lineStart = i + 1
      }
      if (c === '`') {
        i++
        return
      }
      if (c === '$' && source[i + 1] === '{') {
        i += 2
        braces.push(true)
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
      lineStart = i
      continue
    }
    if (SPACE.test(c)) {
      i++
      continue
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      for (let k = i; k < stop; k++) {
        if (source[k] === '\n') {
          line++
          lineStart = k + 1
        }
      }
      i = stop
      continue
    }
    if (c === '"' || c === "'") {
      const start = i
      i++
      while (i < n && source[i] !== c && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1
      i++
      push('string', start, Math.min(i, n))
      continue
    }
    if (c === '`') {
      const start = i
      i++
      push('template', start, start + 1)
      readTemplateText()
      continue
    }
    if (c === '}' && braces.at(-1) === true) {
      braces.pop()
      const start = i
      i++
      push('template', start, start + 1)
      readTemplateText()
      continue
    }
    if (c === '/' && regexAllowedAfter(tokens.at(-1))) {
      const start = i
      i++
      let inClass = false
      while (i < n && source[i] !== '\n') {
        const ch = source[i]!
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === '[') inClass = true
        else if (ch === ']') inClass = false
        else if (ch === '/' && !inClass) break
        i++
      }
      i++
      while (i < n && IDENT_PART.test(source[i]!)) i++
      push('regex', start, Math.min(i, n))
      continue
    }
    if (IDENT_START.test(c)) {
      const start = i
      while (i < n && IDENT_PART.test(source[i]!)) i++
      push('word', start, i)
      continue
    }
    if (DIGIT.test(c)) {
      const start = i
      while (i < n && /[0-9A-Za-z_.]/.test(source[i]!)) i++
      push('number', start, i)
      continue
    }
    if (c === '{') braces.push(false)
    if (c === '}') braces.pop()
    const start = i
    i++
    push('punct', start, i)
  }
  return tokens
}

/** Declarations that start with `export` but can never carry a `from '...'` clause. */
const EXPORT_DECLARATION_WORDS = new Set(['const', 'let', 'var', 'function', 'class', 'async', 'default', 'interface', 'enum', 'abstract'])

/** Whether an `import` or `export` keyword at `index` begins a statement (not `obj.import`, `{ import: 1 }`). */
function isStatementStart(tokens: readonly Token[], index: number): boolean {
  const previous = tokens[index - 1]
  if (previous === undefined) return true
  if (previous.kind === 'punct') return previous.text === ';' || previous.text === '}' || previous.text === '{' || previous.text === ')'
  // Semicolonless JS/TS (ASI): a new line after a string/identifier/number/template ends the prior statement.
  return previous.line < tokens[index]!.line
}

/** The token that precedes an `import(` or `import` keyword is a `.` or `?.`: it is a property access, not the keyword. */
function isMemberAccess(tokens: readonly Token[], index: number): boolean {
  const previous = tokens[index - 1]
  return previous?.kind === 'punct' && (previous.text === '.' || previous.text === '?.')
}

/** Finds every module specifier: `import ... from`, `import 'x'`, `export ... from`, `import('x')`. */
export function scanModuleSpecifiers(source: string): ModuleSpecifier[] {
  const tokens = tokenize(source)
  const found: ModuleSpecifier[] = []
  const add = (token: Token, kind: ModuleSpecifier['kind']): void => {
    const quote = token.text[0] as "'" | '"'
    const start = token.start + 1
    found.push({ specifier: token.text.slice(1, -1), kind, quote, start, end: token.end - 1, line: token.line, column: token.column + 1 })
  }
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.kind !== 'word') continue
    if (isMemberAccess(tokens, index)) continue
    const next = tokens[index + 1]
    if (token.text === 'import') {
      if (next?.kind === 'punct' && next.text === '(') {
        const arg = tokens[index + 2]
        if (arg?.kind === 'string') add(arg, 'dynamic')
        continue
      }
      if (!isStatementStart(tokens, index)) continue
      if (next?.kind === 'punct' && next.text === ':') continue
      if (next?.kind === 'string') {
        add(next, 'import')
        continue
      }
      // `import x from '...'`, `import type { a } from '...'`: the module is the string after the first `from`.
      for (let k = index + 1; k < tokens.length; k++) {
        const t = tokens[k]!
        if (t.kind === 'word' && t.text === 'from' && tokens[k + 1]?.kind === 'string') {
          add(tokens[k + 1]!, 'import')
          break
        }
        if (t.kind === 'string' || t.kind === 'template' || (t.kind === 'punct' && t.text === ';')) break
      }
      continue
    }
    if (token.text === 'export' && isStatementStart(tokens, index)) {
      if (next?.kind === 'word' && EXPORT_DECLARATION_WORDS.has(next.text)) continue
      if (next?.kind === 'punct' && next.text === ':') continue
      for (let k = index + 1; k < tokens.length; k++) {
        const t = tokens[k]!
        if (t.kind === 'punct' && t.text === ';') break
        if (t.kind === 'word' && t.text === 'from' && tokens[k + 1]?.kind === 'string') {
          add(tokens[k + 1]!, 'export')
          break
        }
        if (t.kind === 'word' && (t.text === 'export' || t.text === 'import') && isStatementStart(tokens, k)) break
      }
    }
  }
  return found
}

/** Replaces the `.ts` and `.mts` extension of relative specifiers with `.js` and `.mjs`. Everything else is kept. */
export function rewriteSpecifier(specifier: string): string {
  if (!RELATIVE.test(specifier)) return specifier
  if (specifier.endsWith('.mts')) return `${specifier.slice(0, -4)}.mjs`
  if (specifier.endsWith('.ts')) return `${specifier.slice(0, -3)}.js`
  return specifier
}

/** Rewrites relative `.ts` and `.mts` specifiers in import, export and dynamic import positions only. */
export function rewriteRelativeSpecifiers(source: string): string {
  const edits = scanModuleSpecifiers(source).filter((m) => RELATIVE.test(m.specifier) && rewriteSpecifier(m.specifier) !== m.specifier)
  let out = source
  for (const edit of edits.toReversed()) {
    out = out.slice(0, edit.start) + rewriteSpecifier(edit.specifier) + out.slice(edit.end)
  }
  return out
}

/**
 * Reports every relative specifier of `source` whose target does not exist. `existingFiles` holds the project's
 * source files (paths relative to `root`, `/` separated). A target found there, or on disk under `root`, is accepted.
 * A `.js` or `.mjs` specifier also matches the `.ts` or `.mts` source it is built from.
 */
export function checkRelativeImports(source: string, file: string, root: string, existingFiles: ReadonlySet<string>): CompilerDiagnostic[] {
  const diagnostics: CompilerDiagnostic[] = []
  const fromDir = dirname(join(root, file))
  for (const mod of scanModuleSpecifiers(source)) {
    if (!RELATIVE.test(mod.specifier)) continue
    const target = normalize(join(fromDir, mod.specifier))
    const rel = target.slice(root.length + 1).split('\\').join('/')
    if (targetExists(rel, target, existingFiles)) continue
    diagnostics.push(
      createDiagnostic({
        code: 'FCT_E098',
        file,
        line: mod.line,
        column: mod.column,
        message: `Cannot find the module "${mod.specifier}"`,
        source,
        hint: 'Check the path, or the extension: write the .ts source name and the compiler rewrites it to .js',
      }),
    )
  }
  return diagnostics
}

function targetExists(rel: string, absolute: string, existingFiles: ReadonlySet<string>): boolean {
  if (existingFiles.has(rel)) return true
  const sourceCandidates = sourceVariants(rel)
  if (sourceCandidates.some((candidate) => existingFiles.has(candidate))) return true
  return existsSync(absolute)
}

/** The `.ts` / `.mts` sources a `.js` / `.mjs` path can be built from, so an import of a compiled name still resolves. */
function sourceVariants(rel: string): string[] {
  if (rel.endsWith('.mjs')) return [`${rel.slice(0, -4)}.mts`]
  if (rel.endsWith('.js')) return [`${rel.slice(0, -3)}.ts`]
  return []
}
