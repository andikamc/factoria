/**
 * Message compiler on `Intl`, replacing the `messageformat` dependency. It accepts the part of
 * MessageFormat 2 the framework documents and tests:
 *
 * - placeholders: `Hello {$name}!`
 * - an annotation on the placeholder: `{$count :number}`, `:integer`, `:string`
 * - plural/select: `.input {$count :number}` then `.match $count` and one line per key,
 *   where a key is `zero`, `one`, `two`, `few`, `many`, `other` or `*` (the fallback)
 *
 * Anything else is a syntax error (FCT_E111), so a catalog written for something else fails at the
 * first use instead of printing raw braces.
 *
 * Plural categories come from `Intl.PluralRules`, which is the same ICU data `messageformat` used.
 */

/** Thrown for a message the compiler cannot read; the manager turns it into FCT_E111. */
export class MessageSyntaxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MessageSyntaxError'
  }
}

export interface CompileOptions {
  /** Locale whose plural rules and number formats apply. */
  readonly locale: string
  /** `default` wraps substituted values in bidi isolates (U+2066…U+2069) for right-to-left locales. */
  readonly bidiIsolation?: 'default' | 'none'
}

type Values = Readonly<Record<string, unknown>>

const PLURAL_KEYS = new Set(['zero', 'one', 'two', 'few', 'many', 'other', '*'])

const formatNumber = (value: unknown, locale: string, kind: 'number' | 'integer'): string => {
  const numeric = typeof value === 'bigint' ? Number(value) : Number(value)
  if (!Number.isFinite(numeric)) return String(value)
  return new Intl.NumberFormat(locale, kind === 'integer' ? { maximumFractionDigits: 0 } : {}).format(numeric)
}

/**
 * `{$name}`, `{$count :number}`: the value formatted for the locale. `inherited` carries the annotation of
 * the `.input` declaration: in MessageFormat 2, `{$count} items` inside a `.match $count` whose input is
 * `:number` formats as a number, so `1250001` prints as `1.250.001` in `id`.
 */
function substitute(source: string, values: Values, options: CompileOptions, isolate: (text: string) => string, inherited?: { readonly name: string; readonly annotation: 'number' | 'string' }): string {
  return source.replace(/\{\$([A-Za-z0-9_.]+)(?:\s*:(\w+))?\}/g, (_match, name: string, annotation: string | undefined) => {
    const value = values[name]
    if (value === undefined) return isolate('')
    const effective = annotation ?? (inherited !== undefined && inherited.name === name ? inherited.annotation : undefined)
    if (effective === 'number') return isolate(formatNumber(value, options.locale, 'number'))
    if (effective === 'integer') return isolate(formatNumber(value, options.locale, 'integer'))
    return isolate(String(value))
  })
}

/** Parses `.input {$count :number}\n.match $count\none {{…}}\n* {{…}}` into its selector and branches. */
function parseMatch(source: string): { readonly selector: string; readonly annotation: 'number' | 'string'; readonly branches: ReadonlyMap<string, string> } {
  const lines = source.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const input = /^\.input\s+\{\$([A-Za-z0-9_.]+)(?:\s*:(\w+))?\}$/.exec(lines[0] ?? '')
  const match = /^\.match\s+\$([A-Za-z0-9_.]+)$/.exec(lines[1] ?? '')
  if (input === null || match === null) throw new MessageSyntaxError('A .match message needs `.input {$name}` then `.match $name`.')
  const selector = match[1]!
  if (input[1] !== selector) throw new MessageSyntaxError(`.input selects $${input[1]} but .match selects $${selector}.`)
  const branches = new Map<string, string>()
  for (const line of lines.slice(2)) {
    const at = line.indexOf('{{')
    if (at <= 0 || !line.endsWith('}}')) throw new MessageSyntaxError(`A branch must look like "one {{text}}": ${line}`)
    const key = line.slice(0, at).trim()
    if (!PLURAL_KEYS.has(key)) throw new MessageSyntaxError(`Unknown branch key "${key}".`)
    branches.set(key, line.slice(at + 2, -2))
  }
  if (!branches.has('*') && !branches.has('other')) throw new MessageSyntaxError('A .match message needs a `*` or `other` branch.')
  return { selector, annotation: input[2] === 'integer' ? 'number' : input[2] === 'string' ? 'string' : 'number', branches }
}

/** Compiles `source` once; the returned function formats it with `values`. Throws on invalid syntax. */
export function compileMessage(source: string, options: CompileOptions): (values: Values) => string {
  const isolation = options.bidiIsolation === 'default' ? 'default' : 'none'
  const isolate = isolation === 'none' ? (text: string): string => text : (text: string): string => `\u2066${text}\u2069`
  const trimmed = source.trimStart()

  if (trimmed.startsWith('{{')) {
    // A message that is only a placeholder: `{{{$count} items}}`.
    if (!trimmed.endsWith('}}')) throw new MessageSyntaxError('Unclosed {{ pattern.')
    const inner = trimmed.slice(2, -2)
    return (values) => substitute(inner, values, options, isolate)
  }

  if (trimmed.startsWith('.')) {
    const { selector, annotation, branches } = parseMatch(source)
    const rules = new Intl.PluralRules(options.locale)
    return (values) => {
      const value = values[selector]
      const key =
        annotation === 'string'
          ? String(value ?? '')
          : rules.select(typeof value === 'bigint' ? Number(value) : Number(value))
      const pattern = branches.get(key) ?? branches.get('other') ?? branches.get('*')!
      if (pattern === undefined) throw new MessageSyntaxError(`No branch for "${key}".`)
      return substitute(pattern, values, options, isolate, { name: selector, annotation })
    }
  }

  if (/^\s*\./.test(source)) throw new MessageSyntaxError('A .match message must start with .input.')
  if (/[{}]/.test(source.replace(/\{\$[A-Za-z0-9_.]+(?:\s*:\w+)?\}/g, ''))) throw new MessageSyntaxError('Unsupported syntax: only {$name} placeholders are allowed in a plain message.')
  return (values) => substitute(source, values, options, isolate)
}
