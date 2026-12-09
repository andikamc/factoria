/**
 * String helpers shared by the packages: case conversion built on one word splitter, grapheme-aware `truncate` and
 * `mask`, a prototype-safe `interpolate`, `dedent`, Windows-safe `sanitizeFilename` and `formatRelativeTime`.
 * Dependency-free. Node already has `RegExp.escape`, `Intl.Segmenter`, `Intl.RelativeTimeFormat`,
 * `String.prototype.isWellFormed` and `util.stripVTControlCharacters`, so none of them is repeated here.
 */

const graphemer = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const encoder = new TextEncoder()

function graphemesOf(text: string): string[] {
  return Array.from(graphemer.segment(text), (part) => part.segment)
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength
}

function wholeNumber(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`)
}

const SEPARATORS = /[\s\-_/.]+/u
const LOWER_TO_UPPER = /(\p{Ll})(\p{Lu})/gu
const ACRONYM_END = /(\p{Lu})(\p{Lu}\p{Ll})/gu

/**
 * Splits text into words: on `-`, `_`, `/`, `.` and whitespace, and at a lower-case letter followed by an upper-case one
 * (`fooBar` → `foo`, `Bar`). An acronym stays together until its last capital starts the next word: `XMLHttpRequest` →
 * `XML`, `Http`, `Request`. Digits never start a word: `version2Beta` is one word. `''` gives `[]`.
 */
export function words(text: string): string[] {
  return text
    .split(SEPARATORS)
    .flatMap((part) => part.replace(LOWER_TO_UPPER, '$1 $2').replace(ACRONYM_END, '$1 $2').split(' '))
    .filter((word) => word !== '')
}

/** Upper-cases the first character and leaves the rest as it is. Works on a whole code point, so astral letters are safe. */
export function upperFirst(text: string): string {
  const [head = ''] = text
  return head.toUpperCase() + text.slice(head.length)
}

/** Lower-cases the first character and leaves the rest as it is. Works on a whole code point, so astral letters are safe. */
export function lowerFirst(text: string): string {
  const [head = ''] = text
  return head.toLowerCase() + text.slice(head.length)
}

/** `XMLHttpRequest` → `xmlHttpRequest`; `user_id` → `userId`. Built on {@link words}; `''` gives `''`. */
export function camelCase(text: string): string {
  return words(text)
    .map((word, index) => (index === 0 ? word.toLowerCase() : upperFirst(word.toLowerCase())))
    .join('')
}

/** `blog-post` → `BlogPost`; `XMLHttpRequest` → `XmlHttpRequest`. Built on {@link words}; `''` gives `''`. */
export function pascalCase(text: string): string {
  return words(text)
    .map((word) => upperFirst(word.toLowerCase()))
    .join('')
}

/** `HTTPServer` → `http-server`; `userId` → `user-id`. Built on {@link words}; `''` gives `''`. */
export function kebabCase(text: string): string {
  return words(text)
    .map((word) => word.toLowerCase())
    .join('-')
}

/** `userId` → `USER_ID`; `blog-post` → `BLOG_POST`. Built on {@link words}; `''` gives `''`. */
export function constantCase(text: string): string {
  return words(text)
    .map((word) => word.toUpperCase())
    .join('_')
}

const MINOR_WORDS: ReadonlySet<string> = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'at', 'by'])

/**
 * Title case with words separated by one space. Each word is lower-cased and capitalised, except the minor words
 * (`a`, `an`, `the`, `and`, `or`, `of`, `to`, `in`, `on`, `for`, `at`, `by`), which stay lower-case after the first word.
 * Acronyms are not kept: `XMLHttpRequest` → `Xml Http Request`.
 */
export function titleCase(text: string): string {
  return words(text)
    .map((word, index) => {
      const lower = word.toLowerCase()
      return index > 0 && MINOR_WORDS.has(lower) ? lower : upperFirst(lower)
    })
    .join(' ')
}

/** Options of {@link truncate}. */
export interface TruncateOptions {
  /** Appended when the text is cut. Counted in graphemes against `maxLength`. Default `…`. */
  readonly omission?: string
  /** Cut at the last whitespace that fits, when there is one. Default `false`. */
  readonly wordBoundary?: boolean
}

/**
 * Shortens text to at most `maxLength` grapheme clusters, the omission included. An emoji sequence, a combining mark or
 * a flag is never split. Text that already fits is returned unchanged. RangeError when `maxLength` is not a positive
 * integer or the omission is longer than `maxLength`.
 */
export function truncate(text: string, maxLength: number, options: TruncateOptions = {}): string {
  const { omission = '…', wordBoundary = false } = options
  if (!Number.isSafeInteger(maxLength) || maxLength < 1) {
    throw new RangeError(`truncate: maxLength must be a positive integer, got ${String(maxLength)}`)
  }
  const omissionLength = graphemesOf(omission).length
  if (omissionLength > maxLength) {
    throw new RangeError(`truncate: omission (${omissionLength} characters) is longer than maxLength (${maxLength})`)
  }
  const parts = graphemesOf(text)
  if (parts.length <= maxLength) return text

  let kept = parts.slice(0, maxLength - omissionLength)
  if (wordBoundary) {
    const space = kept.findLastIndex((part) => /^\s$/u.test(part))
    if (space > 0) kept = kept.slice(0, space)
  }
  return kept.join('').trimEnd() + omission
}

/** Options of {@link mask}. */
export interface MaskOptions {
  /** Grapheme clusters kept visible at the start. Default `0`. */
  readonly start?: number
  /** Grapheme clusters kept visible at the end. Default `0`. */
  readonly end?: number
  /** The character that replaces each hidden grapheme. Must be one grapheme cluster. Default `*`. */
  readonly char?: string
}

/**
 * Hides all but the first `start` and last `end` grapheme clusters (Laravel `Str::mask` style), for emails and card
 * numbers in logs. When `start + end` covers the whole text, every grapheme is masked, so a short value is never shown
 * in full. RangeError for a negative or non-integer count, or a `char` that is not exactly one grapheme.
 */
export function mask(text: string, options: MaskOptions = {}): string {
  const { start = 0, end = 0, char = '*' } = options
  wholeNumber('mask: start', start)
  wholeNumber('mask: end', end)
  if (graphemesOf(char).length !== 1) throw new RangeError('mask: char must be exactly one character')

  const parts = graphemesOf(text)
  if (start + end >= parts.length) return char.repeat(parts.length)
  return parts.slice(0, start).join('') + char.repeat(parts.length - start - end) + parts.slice(parts.length - end).join('')
}

/** Options of {@link interpolate}. */
export interface InterpolateOptions {
  /**
   * What a placeholder with no own value becomes: `throw` raises an Error, `keep` leaves `{name}` as written, `empty`
   * removes it. Default `throw`.
   */
  readonly onMissing?: 'keep' | 'empty' | 'throw'
}

const PLACEHOLDER = /\{\{|\}\}|\{([^{}]+)\}/g

type Lookup = { readonly found: true; readonly value: unknown } | { readonly found: false }

function lookup(values: object, path: string): Lookup {
  let current: unknown = values
  for (const key of path.split('.')) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) return { found: false }
    current = (current as Record<string, unknown>)[key]
  }
  return { found: true, value: current }
}

/**
 * Fills `{name}` and `{a.b}` placeholders from `values`. `{{` and `}}` write a literal brace. Only own properties are
 * read, so `{constructor}` and `{__proto__}` count as missing. Each value goes through `String()`. Missing values follow
 * `onMissing`, which defaults to throwing.
 */
export function interpolate(template: string, values: Readonly<Record<string, unknown>>, options: InterpolateOptions = {}): string {
  const { onMissing = 'throw' } = options
  return template.replace(PLACEHOLDER, (match, path: string | undefined) => {
    if (path === undefined) return match === '{{' ? '{' : '}'
    const found = lookup(values, path)
    if (found.found) return String(found.value)
    if (onMissing === 'keep') return match
    if (onMissing === 'empty') return ''
    throw new Error(`interpolate: no value for "{${path}}"`)
  })
}

function dedentLines(text: string): string {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() === '') lines.shift()
  if (lines.at(-1)?.trim() === '') lines.pop()

  let common = Infinity
  for (const line of lines) {
    if (line.trim() !== '') common = Math.min(common, line.match(/^[ \t]*/)?.[0].length ?? 0)
  }
  const strip = Number.isFinite(common) ? common : 0
  return lines.map((line) => line.slice(strip)).join('\n')
}

/**
 * Removes the indentation shared by every non-blank line, then one leading and one trailing blank line. A tab counts as
 * one character. Line endings become `\n`. Works as a function (`dedent(text)`) and as a tag (`` dedent`...` ``), where
 * the values are converted with `String()` before the indentation is measured.
 */
export function dedent(text: string): string
export function dedent(strings: TemplateStringsArray, ...values: unknown[]): string
export function dedent(input: string | TemplateStringsArray, ...values: unknown[]): string {
  if (typeof input === 'string') return dedentLines(input)
  let text = input[0] ?? ''
  for (let index = 0; index < values.length; index++) text += String(values[index]) + (input[index + 1] ?? '')
  return dedentLines(text)
}

/** Options of {@link sanitizeFilename}. */
export interface SanitizeFilenameOptions {
  /** Replaces each unsafe character, and prefixes a Windows reserved name. Must contain no unsafe character. Default `_`. */
  readonly replacement?: string
  /** Longest result in UTF-8 bytes. A positive integer. Default `255`. */
  readonly maxBytes?: number
}

// Windows also treats the superscript digits ¹ ² ³ as COM/LPT port numbers (Microsoft "Naming Files, Paths, and Namespaces").
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i

function isUnsafeChar(char: string): boolean {
  const code = char.charCodeAt(0)
  return code <= 0x1f || code === 0x7f || '/\\:*?"<>|'.includes(char)
}

function isReserved(name: string): boolean {
  return RESERVED_NAME.test((name.split('.')[0] ?? '').trimEnd())
}

function takeBytes(parts: readonly string[], budget: number): string {
  let out = ''
  let used = 0
  for (const part of parts) {
    const size = byteLength(part)
    if (used + size > budget) break
    used += size
    out += part
  }
  return out
}

function fit(text: string, maxBytes: number, fallback: string): string {
  if (byteLength(text) <= maxBytes) return text
  const dot = text.lastIndexOf('.')
  const extension = dot > 0 ? text.slice(dot) : ''
  const extensionBytes = byteLength(extension)
  if (extension !== '' && extensionBytes < maxBytes) {
    const stem = takeBytes(graphemesOf(text.slice(0, dot)), maxBytes - extensionBytes).replace(/[. ]+$/, '')
    if (stem !== '') return stem + extension
  }
  return takeBytes(graphemesOf(text), maxBytes).replace(/[. ]+$/, '') || fallback
}

/**
 * Makes a file name safe on every common file system. Unsafe characters (`/ \ : * ? " < > |` and control characters)
 * become `replacement`; leading and trailing dots and spaces are removed, so `.` and `..` vanish. An empty result becomes
 * `replacement`. A Windows reserved name (`CON`, `NUL`, `COM1`…`COM9`, `LPT1`…`LPT9`, any case, with or without an
 * extension) gets `replacement` in front. Longer names are cut to `maxBytes` UTF-8 bytes, keeping the extension and
 * never splitting a grapheme. With an empty `replacement`, a reserved name cannot be made safe, so it throws. TypeError
 * when `replacement` holds an unsafe character, or when the result would be empty or only dots and spaces (possible
 * only with such a `replacement`); RangeError for a bad `maxBytes` or a `replacement` longer than it.
 */
export function sanitizeFilename(name: string, options: SanitizeFilenameOptions = {}): string {
  const { replacement = '_', maxBytes = 255 } = options
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(`sanitizeFilename: maxBytes must be a positive integer, got ${String(maxBytes)}`)
  }
  if (Array.from(replacement).some(isUnsafeChar)) {
    throw new TypeError('sanitizeFilename: replacement must not contain / \\ : * ? " < > | or a control character')
  }
  if (byteLength(replacement) > maxBytes) {
    throw new RangeError(`sanitizeFilename: replacement (${byteLength(replacement)} bytes) is longer than maxBytes (${maxBytes})`)
  }

  const replaced = Array.from(name, (char) => (isUnsafeChar(char) ? replacement : char)).join('')
  const trimmed = replaced.replace(/^[. ]+|[. ]+$/g, '')
  let result = fit(trimmed === '' ? replacement : trimmed, maxBytes, replacement)
  if (isReserved(result)) result = fit(replacement + result, maxBytes, replacement)
  if (isReserved(result)) {
    throw new TypeError(`sanitizeFilename: "${name}" is a Windows reserved name and replacement "${replacement}" cannot make it safe`)
  }
  // A replacement made of dots or spaces (or empty) could otherwise turn the name into '', '.', '..' or ' '.
  if (/^[. ]*$/.test(result)) {
    throw new TypeError(`sanitizeFilename: "${name}" leaves no usable name with replacement "${replacement}"`)
  }
  return result
}

/** Options of {@link formatRelativeTime}. */
export interface RelativeTimeOptions {
  /** The moment the difference is measured from, as epoch milliseconds or a `Date`. Default `Date.now()`. */
  readonly now?: number | Date
  /** BCP 47 locale for `Intl.RelativeTimeFormat`. Default `en`. */
  readonly locale?: string
  /** `auto` says `yesterday` or `now`; `always` says `1 day ago`. Default `auto`. */
  readonly numeric?: 'always' | 'auto'
}

const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['week', 604_800],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
  ['second', 1],
]

function timeOf(value: number | Date): number {
  const time = value instanceof Date ? value.getTime() : value
  if (!Number.isFinite(time)) throw new RangeError(`formatRelativeTime: not a valid time: ${String(value)}`)
  return time
}

/**
 * Describes `date` relative to `now`, in the largest unit that fits (year, month of 30 days, week, day, hour, minute,
 * second), truncated toward zero: `in 2 hours`, `3 days ago`, `yesterday`. Uses `Intl.RelativeTimeFormat`.
 * RangeError for an invalid date or an invalid locale.
 */
export function formatRelativeTime(date: number | Date, options: RelativeTimeOptions = {}): string {
  const { now = Date.now(), locale = 'en', numeric = 'auto' } = options
  const seconds = (timeOf(date) - timeOf(now)) / 1000
  const magnitude = Math.abs(seconds)
  const [unit, size] = UNITS.find(([, unitSeconds]) => magnitude >= unitSeconds) ?? ['second', 1]
  return new Intl.RelativeTimeFormat(locale, { numeric }).format(Math.trunc(seconds / size), unit)
}
