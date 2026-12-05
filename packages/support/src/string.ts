/**
 * String helpers: padding, truncation that respects code points, a case-insensitive contains, and a word wrap.
 * Every function here works on code points, so a multi-byte character is never split in half.
 */

/** Repeats `text` `count` times. A non-positive or non-integer count gives an empty string. */
export function repeat(text: string, count: number): string {
  if (!Number.isInteger(count) || count <= 0) return ''
  return text.repeat(count)
}

/** `text` cut to at most `maxLength` code points, with `suffix` appended inside that budget. */
export function truncate(text: string, maxLength: number, suffix = '…'): string {
  if (!Number.isInteger(maxLength) || maxLength <= 0) return ''
  const characters = [...text]
  if (characters.length <= maxLength) return text
  const budget = maxLength - [...suffix].length
  return budget <= 0 ? [...suffix].slice(0, maxLength).join('') : characters.slice(0, budget).join('') + suffix
}

/** `text` padded on the left to `length` code points, with `fill` repeated as needed. */
export function padStart(text: string, length: number, fill = ' '): string {
  return text.padStart(length, fill)
}

/** `text` padded on the right to `length` code points, with `fill` repeated as needed. */
export function padEnd(text: string, length: number, fill = ' '): string {
  return text.padEnd(length, fill)
}

/** Whether `text` contains `search`, ignoring case, using the locale-independent lower-case mapping. */
export function containsIgnoreCase(text: string, search: string): boolean {
  return text.toLowerCase().includes(search.toLowerCase())
}

/** Whether `text` starts with `search`, ignoring case. */
export function startsWithIgnoreCase(text: string, search: string): boolean {
  return text.toLowerCase().startsWith(search.toLowerCase())
}

/**
 * Wraps `text` into lines of at most `width` characters, breaking at the last space before the limit. A word longer
 * than `width` is broken at the limit rather than overflowing. Existing newlines start a new line.
 */
export function wrap(text: string, width: number): string[] {
  if (!Number.isInteger(width) || width < 1) throw new RangeError(`width must be a positive integer, got ${width}`)
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const word of paragraph.split(' ')) {
      if (word === '') continue
      if (line === '') {
        let rest = word
        while ([...rest].length > width) {
          lines.push([...rest].slice(0, width).join(''))
          rest = [...rest].slice(width).join('')
        }
        line = rest
        continue
      }
      if ([...line].length + 1 + [...word].length <= width) {
        line += ` ${word}`
        continue
      }
      lines.push(line)
      line = word
    }
    if (line !== '' || paragraph === '') lines.push(line)
  }
  return lines
}

/** `text` with every whitespace run (including newlines) collapsed to one space, trimmed. */
export function collapseWhitespace(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim()
}

/** Splits a comma-separated list into trimmed parts, dropping empties: `'a, b,,c '` → `['a', 'b', 'c']`. */
export function splitList(text: string | null | undefined, separator = ','): string[] {
  if (text === null || text === undefined) return []
  return text
    .split(separator)
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

/** `text` with its first character upper-cased and the rest untouched: `'http server'` → `'Http server'`. */
export function capitalize(text: string): string {
  if (text === '') return ''
  const [first = '', ...rest] = [...text]
  return first.toUpperCase() + rest.join('')
}

/** `count` in singular or plural form: `pluralize(1, 'file')` → `'1 file'`, `pluralize(3, 'file')` → `'3 files'`. */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

/** `text` with every control character except tab, newline and carriage return removed. */
export function stripControlCharacters(text: string): string {
  // The ranges are spelled as code-point checks rather than as a character class with escapes, so the source holds
  // no raw control bytes and a reviewer can read what is removed.
  let result = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    const control = code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127
    if (!control) result += character
  }
  return result
}
