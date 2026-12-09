/** Escaping for SpreadsheetML: text, attributes, and the characters XML 1.0 forbids. */

/**
 * XML 1.0 forbids most C0 control characters, and a stray lone surrogate breaks the encoder. Excel then
 * reports "unreadable content", which is exactly the failure this removes. Tab, LF and CR survive, and so
 * does a valid surrogate pair (an emoji or any character outside the BMP): only an unpaired half is removed.
 */
// oxlint-disable-next-line no-control-regex -- matching the control characters XML 1.0 forbids is the point
const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

export const sanitize = (value: string): string => value.replace(INVALID_XML, '')

export const escapeText = (value: string): string =>
  sanitize(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export const escapeAttribute = (value: string): string => escapeText(value).replaceAll('"', '&quot;')

/** Excel's own limit for a cell's text; longer text is cut rather than refused. */
export const MAX_CELL_TEXT = 32_767

export const clipCellText = (value: string): string => {
  if (value.length <= MAX_CELL_TEXT) return value
  // A cut between the two halves of a surrogate pair would leave a lone high surrogate: drop it too.
  const end = /[\ud800-\udbff]/.test(value[MAX_CELL_TEXT - 1]!) ? MAX_CELL_TEXT - 1 : MAX_CELL_TEXT
  return value.slice(0, end)
}

/**
 * A sheet name Excel accepts: 31 characters, none of `[]:*?/\`, not blank, not a reserved word, unique
 * case-insensitively. `taken` holds the names already used, so a duplicate becomes `Name (2)`.
 */
export function sheetName(raw: string, taken: ReadonlySet<string>, replacement = '-'): string {
  const cleaned = sanitize(raw).replace(/[[\]:*?/\\]/g, replacement).trim().slice(0, 31) || 'Sheet'
  const reserved = /^(history)$/i.test(cleaned)
  let name = reserved ? `${cleaned} (2)` : cleaned
  let counter = 2
  while (taken.has(name.toLowerCase())) {
    const suffix = ` (${counter++})`
    name = `${cleaned.slice(0, 31 - suffix.length)}${suffix}`
  }
  return name
}
