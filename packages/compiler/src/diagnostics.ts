/** Human-readable compiler diagnostics: the offending line with a pointer under the column. */
import type { CompilerDiagnostic, DiagnosticSeverity } from './contracts.ts'

const GUTTER_WIDTH = 5

/**
 * Renders the 1-based `line` of `source` with a pointer under `column`:
 * `   12 | import x from './missing.ts'` and `      |        ^` on the next line.
 * A line past the end of the source renders as an empty line.
 */
export function codeSnippet(source: string, line: number, column: number): string {
  const text = (source.split('\n')[line - 1] ?? '').replace(/\r$/, '')
  const pointer = ' '.repeat(Math.max(0, column - 1))
  return `${String(line).padStart(GUTTER_WIDTH)} | ${text}\n${' '.repeat(GUTTER_WIDTH)} | ${pointer}^`
}

/** The fields `createDiagnostic` takes; severity defaults to `error`. */
export interface DiagnosticInput {
  readonly code: CompilerDiagnostic['code']
  readonly severity?: DiagnosticSeverity
  readonly file: string
  readonly line: number
  readonly column: number
  readonly message: string
  /** Source text of `file`; when given, the diagnostic carries a snippet of the offending line. */
  readonly source?: string
  readonly hint?: string
}

/** Builds a diagnostic. The severity is `error` unless given, and `snippet` is set only when `source` is given. */
export function createDiagnostic(input: DiagnosticInput): CompilerDiagnostic {
  const base = {
    code: input.code,
    severity: input.severity ?? 'error',
    file: input.file,
    line: input.line,
    column: input.column,
    message: input.message,
  } as const
  const withSnippet = input.source === undefined ? base : { ...base, snippet: codeSnippet(input.source, input.line, input.column) }
  return input.hint === undefined ? withSnippet : { ...withSnippet, hint: input.hint }
}

/** One diagnostic as text: `file:line:column severity CODE: message`, then the snippet and the hint when present. */
export function formatDiagnostic(diagnostic: CompilerDiagnostic): string {
  const head = `${diagnostic.file}:${diagnostic.line}:${diagnostic.column} ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`
  const parts = [head]
  if (diagnostic.snippet !== undefined) parts.push(diagnostic.snippet)
  if (diagnostic.hint !== undefined) parts.push(`hint: ${diagnostic.hint}`)
  return parts.join('\n')
}

/** Every diagnostic, one after another, separated by a blank line. Empty string for an empty list. */
export function formatDiagnostics(diagnostics: readonly CompilerDiagnostic[]): string {
  return diagnostics.map(formatDiagnostic).join('\n\n')
}
