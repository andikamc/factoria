/**
 * Lexer of `.tpl.html` templates. Turns the source into tokens, each with its 1-based line:
 * text, `{{ }}` / `{!! !!}` outputs, `@directives`, and `<x-component>` tags.
 */

/** A syntax problem with the line it was found on; the compiler adds the file name. */
export class TemplateSyntaxError extends Error {
  readonly line: number
  constructor(message: string, line: number) {
    super(message)
    this.name = 'TemplateSyntaxError'
    this.line = line
  }
}

export interface Attribute {
  readonly name: string
  /** `true` for a bare attribute (`<x-card open>`). */
  readonly value: string | true
  /** `:name="expr"`: the value is an expression. */
  readonly dynamic: boolean
}

export type Token =
  | { readonly type: 'text'; readonly value: string; readonly line: number }
  | { readonly type: 'output'; readonly raw: boolean; readonly code: string; readonly line: number }
  | { readonly type: 'directive'; readonly name: string; readonly args: string | undefined; readonly line: number }
  | { readonly type: 'open'; readonly tag: string; readonly attrs: readonly Attribute[]; readonly selfClosing: boolean; readonly line: number }
  | { readonly type: 'close'; readonly tag: string; readonly line: number }

/** Directives that take a parenthesised argument. */
const WITH_ARGS = new Set(['if', 'elseif', 'each', 'layout', 'section', 'yield', 'include', 'json', 'fragment', 'renderFragment'])
/** Directives that take an optional parenthesised argument. */
const OPTIONAL_ARGS = new Set(['vite'])
/** Directives without arguments. */
const WITHOUT_ARGS = new Set(['else', 'endif', 'empty', 'endeach', 'endsection', 'endfragment', 'csrf', 'cspNonce', 'formTrap', 'inertia', 'inertiaHead'])

const SPECIAL = /\{\{--|\{\{|\{!!|@@|@[A-Za-z]+|<\/?x-/g
const TAG_NAME = /^[A-Za-z][\w.-]*(?::[A-Za-z][\w.-]*)?/

function countLines(text: string): number {
  let count = 0
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) count++
  return count
}

/**
 * `true` when `source` before `at` ends with `name=` inside an open HTML tag, so a `{{ }}` at `at` is an unquoted
 * attribute value. Reads the source, not the text buffer, so a second dynamic attribute of the same tag counts too;
 * quoted values and earlier `{{ }}` outputs are skipped, so a `>` inside them does not end the tag.
 */
function isBareAttributeValue(source: string, at: number): boolean {
  let open = at
  do open = open === 0 ? -1 : source.lastIndexOf('<', open - 1)
  while (open !== -1 && !/[A-Za-z]/.test(source[open + 1] ?? ''))
  if (open === -1) return false
  let quote = ''
  for (let i = open + 1; i < at; i++) {
    const char = source[i]!
    if (quote !== '') {
      if (char === quote) quote = ''
    } else if (source.startsWith('{{', i)) {
      const end = source.indexOf('}}', i + 2)
      if (end === -1 || end >= at) return false
      i = end + 1
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return false
    }
  }
  return quote === '' && /\s[^\s="'<>{}]+=$/.test(source.slice(open, at))
}

/** Index just past the closing quote of the string starting at `start`. */
function skipString(source: string, start: number, line: number): number {
  const quote = source[start]!
  for (let i = start + 1; i < source.length; i++) {
    const c = source[i]
    if (c === '\\') i++
    else if (c === quote) return i + 1
    else if (c === '\n') break
  }
  throw new TemplateSyntaxError('Unterminated string in an expression', line + countLines(source.slice(0, start)))
}

/** Index of the `}}` that closes `{{` (string- and brace-aware), or -1. */
function findOutputEnd(source: string, from: number, line: number): number {
  let depth = 0
  for (let i = from; i < source.length; i++) {
    const c = source[i]!
    if (c === '"' || c === "'") i = skipString(source, i, line) - 1
    else if (c === '{') depth++
    else if (c === '}') {
      if (depth > 0) depth--
      else if (source[i + 1] === '}') return i
    }
  }
  return -1
}

/** Index of the `!!}` that closes `{!!` (string-aware), or -1. */
function findRawEnd(source: string, from: number, line: number): number {
  for (let i = from; i < source.length; i++) {
    const c = source[i]!
    if (c === '"' || c === "'") i = skipString(source, i, line) - 1
    else if (c === '!' && source.startsWith('!!}', i)) return i
  }
  return -1
}

/** Reads `( ... )` starting at `open`; returns the inside and the index after `)`. */
function readParens(source: string, open: number, line: number): { readonly inner: string; readonly end: number } {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    const c = source[i]!
    if (c === '"' || c === "'") i = skipString(source, i, line) - 1
    else if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0) {
        if (c !== ')') break
        return { inner: source.slice(open + 1, i), end: i + 1 }
      }
    }
  }
  throw new TemplateSyntaxError('Unclosed "(" in a directive', line + countLines(source.slice(0, open)))
}

function readAttributes(source: string, from: number, tagLine: number): { readonly attrs: Attribute[]; readonly selfClosing: boolean; readonly end: number } {
  const attrs: Attribute[] = []
  let i = from
  const here = (): number => tagLine + countLines(source.slice(from, i))
  for (;;) {
    while (i < source.length && /\s/.test(source[i]!)) i++
    if (i >= source.length) throw new TemplateSyntaxError('Unclosed component tag', tagLine)
    if (source[i] === '>') return { attrs, selfClosing: false, end: i + 1 }
    if (source.startsWith('/>', i)) return { attrs, selfClosing: true, end: i + 2 }
    const match = /^[:A-Za-z_][\w.:-]*/.exec(source.slice(i))
    if (match === null) throw new TemplateSyntaxError(`Unexpected "${source[i]}" in a component tag`, here())
    i += match[0].length
    const dynamic = match[0].startsWith(':')
    const name = dynamic ? match[0].slice(1) : match[0]
    if (name === '') throw new TemplateSyntaxError('Empty attribute name', here())
    if (source[i] !== '=') {
      if (dynamic) throw new TemplateSyntaxError(`The dynamic attribute ":${name}" needs a value`, here())
      attrs.push({ name, value: true, dynamic: false })
      continue
    }
    i++
    const quote = source[i]
    let value: string
    if (quote === '"' || quote === "'") {
      const end = source.indexOf(quote, i + 1)
      if (end === -1) throw new TemplateSyntaxError(`Unterminated value of the attribute "${name}"`, here())
      value = source.slice(i + 1, end)
      i = end + 1
    } else {
      const bare = /^[^\s>]+/.exec(source.slice(i))
      if (bare === null) throw new TemplateSyntaxError(`Missing value of the attribute "${name}"`, here())
      value = bare[0]
      if (value.endsWith('/') && source[i + value.length] === '>') value = value.slice(0, -1)
      i += value.length
    }
    attrs.push({ name, value, dynamic })
  }
}

/** Splits a template into tokens. Throws {@link TemplateSyntaxError}. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let line = 1
  let pos = 0
  let text = ''
  let textLine = 1

  const addText = (value: string): void => {
    if (text === '') textLine = line
    text += value
  }
  const flush = (): void => {
    if (text !== '') tokens.push({ type: 'text', value: text, line: textLine })
    text = ''
  }
  /** Moves `pos` to `to`, counting the lines passed over. */
  const advance = (to: number): void => {
    line += countLines(source.slice(pos, to))
    pos = to
  }

  SPECIAL.lastIndex = 0
  for (;;) {
    SPECIAL.lastIndex = pos
    const match = SPECIAL.exec(source)
    if (match === null) {
      addText(source.slice(pos))
      advance(source.length)
      break
    }
    const at = match.index
    const found = match[0]
    addText(source.slice(pos, at))
    advance(at)

    if (found === '@@') {
      addText('@')
      advance(at + 2)
    } else if (found === '{{--') {
      const end = source.indexOf('--}}', at + 4)
      if (end === -1) throw new TemplateSyntaxError('Unterminated comment: missing "--}}"', line)
      flush()
      advance(end + 4)
    } else if (found === '{{') {
      const end = findOutputEnd(source, at + 2, line)
      if (end === -1) throw new TemplateSyntaxError('Unterminated "{{": missing "}}"', line)
      // `<a title={{ v }}>`: an unquoted attribute value ends at a space, so the output is quoted here.
      const bare = isBareAttributeValue(source, at)
      if (bare) addText('"')
      flush()
      tokens.push({ type: 'output', raw: false, code: source.slice(at + 2, end), line })
      if (bare) tokens.push({ type: 'text', value: '"', line })
      advance(end + 2)
    } else if (found === '{!!') {
      const end = findRawEnd(source, at + 3, line)
      if (end === -1) throw new TemplateSyntaxError('Unterminated "{!!": missing "!!}"', line)
      flush()
      tokens.push({ type: 'output', raw: true, code: source.slice(at + 3, end), line })
      advance(end + 3)
    } else if (found.startsWith('@')) {
      const name = found.slice(1)
      const known = WITH_ARGS.has(name) || OPTIONAL_ARGS.has(name) || WITHOUT_ARGS.has(name)
      if (!known) {
        addText(found)
        advance(at + found.length)
        continue
      }
      let end = at + found.length
      let args: string | undefined
      if (WITH_ARGS.has(name) || OPTIONAL_ARGS.has(name)) {
        let open = end
        while (source[open] === ' ' || source[open] === '\t') open++
        if (source[open] === '(') {
          const parens = readParens(source, open, line)
          args = parens.inner
          end = parens.end
        } else if (WITH_ARGS.has(name)) {
          throw new TemplateSyntaxError(`@${name} needs an argument in parentheses, as in @${name}(…)`, line)
        }
      }
      flush()
      tokens.push({ type: 'directive', name, args, line })
      // A directive on its own line leaves no blank line behind.
      advance(end)
    } else {
      // `<x-name` or `</x-name`
      const closing = found === '</x-'
      const rest = source.slice(at + found.length - 2)
      const name = TAG_NAME.exec(rest)
      if (name === null) {
        addText(found)
        advance(at + found.length)
        continue
      }
      const nameEnd = at + found.length - 2 + name[0].length
      flush()
      if (closing) {
        const close = /^\s*>/.exec(source.slice(nameEnd))
        if (close === null) throw new TemplateSyntaxError(`Expected ">" to close </${name[0]}`, line)
        tokens.push({ type: 'close', tag: name[0], line })
        advance(nameEnd + close[0].length)
      } else {
        const tag = readAttributes(source, nameEnd, line)
        tokens.push({ type: 'open', tag: name[0], attrs: tag.attrs, selfClosing: tag.selfClosing, line })
        advance(tag.end)
      }
    }
  }
  flush()
  return tokens
}
