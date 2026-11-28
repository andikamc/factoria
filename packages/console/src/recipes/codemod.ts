import { stripTypeScriptTypes } from 'node:module'
import { FactoriaError } from '@factoria-js/core'
import type { RecipeImport } from '../contracts.ts'

/**
 * Text codemods for `factoria.config.ts`. A small scanner skips strings, template literals and
 * comments, so brackets inside them are never mistaken for code. Every result is parsed by
 * Node's own TypeScript stripper before it is accepted; anything unexpected raises FCT_E064
 * with the change to make by hand, so a codemod can never write a broken file.
 */

const OPEN: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' }

/** Index just past a string, template literal or comment starting at `index`, or `index` when none starts there. */
function skipNonCode(source: string, index: number): number {
  const char = source[index]
  const next = source[index + 1]
  if (char === '/' && next === '/') {
    const end = source.indexOf('\n', index)
    return end === -1 ? source.length : end
  }
  if (char === '/' && next === '*') {
    const end = source.indexOf('*/', index + 2)
    return end === -1 ? source.length : end + 2
  }
  if (char === "'" || char === '"') {
    let cursor = index + 1
    while (cursor < source.length && source[cursor] !== char) cursor += source[cursor] === '\\' ? 2 : 1
    return cursor + 1
  }
  if (char === '`') {
    let cursor = index + 1
    while (cursor < source.length && source[cursor] !== '`') {
      if (source[cursor] === '\\') cursor += 2
      else if (source[cursor] === '$' && source[cursor + 1] === '{') cursor = matchClose(source, cursor + 1) + 1
      else cursor++
    }
    return cursor + 1
  }
  return index
}

/** Index of the bracket closing the one at `open`, skipping strings and comments. */
function matchClose(source: string, open: number): number {
  const stack: string[] = [OPEN[source[open] as string] as string]
  let index = open + 1
  while (index < source.length) {
    const skipped = skipNonCode(source, index)
    if (skipped !== index) {
      index = skipped
      continue
    }
    const char = source[index] as string
    if (char in OPEN) stack.push(OPEN[char] as string)
    else if (char === ')' || char === ']' || char === '}') {
      if (stack.pop() !== char) return -1
      if (stack.length === 0) return index
    }
    index++
  }
  return -1
}

/** Index of the first `needle` at bracket depth 0 relative to `from`, outside strings and comments; -1 if none. */
function findTopLevel(source: string, needle: string, from: number, to: number): number {
  let depth = 0
  let index = from
  while (index < to) {
    const skipped = skipNonCode(source, index)
    if (skipped !== index) {
      index = skipped
      continue
    }
    const char = source[index] as string
    if (depth === 0 && source.startsWith(needle, index)) return index
    if (char in OPEN) depth++
    else if (char === ')' || char === ']' || char === '}') depth--
    index++
  }
  return -1
}

function cannotApply(change: string, reason: string): never {
  throw new FactoriaError('FCT_E064', `Cannot update factoria.config.ts automatically (${reason}). Apply this change by hand: ${change}`)
}

/** Throws FCT_E064 unless `source` is syntactically valid TypeScript that Node can run. */
export function assertValidTypeScript(source: string, change: string): void {
  try {
    stripTypeScriptTypes(source)
  } catch (cause) {
    throw new FactoriaError('FCT_E064', `The updated factoria.config.ts would not be valid TypeScript. Apply this change by hand: ${change}`, { cause })
  }
}

/** True when an import of `from` already exists (any form). */
export function hasImportFrom(source: string, from: string): boolean {
  for (const quote of ["'", '"']) {
    if (source.includes(`from ${quote}${from}${quote}`) || source.includes(`import ${quote}${from}${quote}`)) return true
  }
  return false
}

/** Adds `import { names } from 'from'` after the last top-of-file import (or at the top). */
export function addImport(source: string, entry: RecipeImport): string {
  if (hasImportFrom(source, entry.from)) return source
  const statement = `import { ${entry.names.join(', ')} } from '${entry.from}'\n`
  let insertAt = 0
  let index = 0
  // Walk leading imports and comments; insert after the last import statement line.
  while (index < source.length) {
    const lineEnd = source.indexOf('\n', index)
    const line = source.slice(index, lineEnd === -1 ? source.length : lineEnd)
    const trimmed = line.trim()
    if (trimmed.startsWith('import ')) {
      // A multi-line import ends at the line holding its `from '…'`.
      let end = lineEnd === -1 ? source.length : lineEnd + 1
      if (!trimmed.includes(' from ') && !trimmed.startsWith("import '") && !trimmed.startsWith('import "')) {
        const fromAt = source.indexOf(' from ', index)
        if (fromAt === -1) break
        const fromLineEnd = source.indexOf('\n', fromAt)
        end = fromLineEnd === -1 ? source.length : fromLineEnd + 1
      }
      insertAt = end
      index = end
      continue
    }
    if (trimmed === '' || trimmed.startsWith('//')) {
      index = lineEnd === -1 ? source.length : lineEnd + 1
      continue
    }
    break
  }
  return source.slice(0, insertAt) + statement + source.slice(insertAt)
}

/** Bounds of the object literal passed to `export default defineConfig({ … })` (or `export default { … }`). */
function configObject(source: string, change: string): { open: number; close: number } {
  const exportAt = source.indexOf('export default')
  if (exportAt === -1) cannotApply(change, 'no `export default` was found')
  let open = source.indexOf('{', exportAt)
  const call = source.indexOf('(', exportAt)
  if (call !== -1 && call < open) {
    const callClose = matchClose(source, call)
    open = source.indexOf('{', call)
    if (callClose === -1 || open === -1 || open > callClose) cannotApply(change, 'the default export is not `defineConfig({ … })`')
  }
  if (open === -1) cannotApply(change, 'the default export is not an object literal')
  const close = matchClose(source, open)
  if (close === -1) cannotApply(change, 'the config object is not closed')
  return { open, close }
}

/** Indentation of the line holding `index`. */
function indentAt(source: string, index: number): string {
  const lineStart = source.lastIndexOf('\n', index) + 1
  let end = lineStart
  while (source[end] === ' ' || source[end] === '\t') end++
  return source.slice(lineStart, end)
}

/**
 * Appends `expression` to the `plugins: [...]` array of the config object, creating the
 * property when missing. Returns the source unchanged when an identical entry already exists.
 */
export function addPlugin(source: string, expression: string): string {
  const change = `add ${expression} to plugins in factoria.config.ts`
  const { open, close } = configObject(source, change)
  const key = findTopLevel(source, 'plugins', open + 1, close)
  if (key === -1) {
    const indent = `${indentAt(source, open)}  `
    const body = source.slice(open + 1, close)
    const trimmed = body.trimEnd()
    const needsComma = trimmed !== '' && !trimmed.endsWith(',') && !trimmed.endsWith('{')
    if (!body.includes('\n')) {
      const spacer = body.trim() === '' ? '' : `${body.trimEnd()}${needsComma ? ',' : ''} `
      return `${source.slice(0, open + 1)} ${spacer}plugins: [${expression}] ${source.slice(close)}`.replace('{  ', '{ ')
    }
    const before = source.slice(0, open + 1) + trimmed + (needsComma ? ',' : '')
    return `${before}\n${indent}plugins: [${expression}],\n${indentAt(source, close)}${source.slice(close)}`
  }
  const bracket = source.indexOf('[', key)
  const colon = source.indexOf(':', key)
  if (colon === -1 || bracket === -1 || source.slice(colon + 1, bracket).trim() !== '') cannotApply(change, '`plugins` is not an array literal')
  const end = matchClose(source, bracket)
  if (end === -1) cannotApply(change, 'the plugins array is not closed')
  const inner = source.slice(bracket + 1, end)
  if (inner.split(',').some((item) => item.trim() === expression)) return source
  const trimmedInner = inner.trimEnd()
  if (trimmedInner.trim() === '') return `${source.slice(0, bracket + 1)}${expression}${source.slice(end)}`
  if (!inner.includes('\n')) {
    const separator = trimmedInner.endsWith(',') ? ' ' : ', '
    return `${source.slice(0, bracket + 1)}${trimmedInner}${separator}${expression}${source.slice(end)}`
  }
  const itemIndent = indentAt(source, bracket + 1 + inner.search(/\S/))
  const head = source.slice(0, bracket + 1) + trimmedInner + (trimmedInner.endsWith(',') ? '' : ',')
  return `${head}\n${itemIndent}${expression},\n${indentAt(source, end)}${source.slice(end)}`
}

/** Appends env keys missing from a `.env.example` text. */
export function addEnvKeys(source: string, keys: readonly { readonly key: string; readonly example: string; readonly comment?: string }[]): string {
  const present = new Set(
    source
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => line.slice(0, line.indexOf('=') === -1 ? line.length : line.indexOf('=')).trim()),
  )
  let out = source
  for (const entry of keys) {
    if (present.has(entry.key)) continue
    if (out !== '' && !out.endsWith('\n')) out += '\n'
    if (entry.comment !== undefined) out += `# ${entry.comment}\n`
    out += `${entry.key}=${entry.example}\n`
  }
  return out
}
