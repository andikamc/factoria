interface Range {
  readonly tag: string
  readonly q: number
  readonly order: number
}

/** Parses `Accept-Language` into tags sorted by quality (stable for equal q). `q=0` entries and `*` are dropped. */
export function parseAcceptLanguage(header: string | null | undefined): readonly string[] {
  if (header === null || header === undefined || header.length > 1024) return []
  const ranges: Range[] = []
  header.split(',').forEach((part, order) => {
    const [tagPart, ...params] = part.trim().split(';')
    const tag = tagPart?.trim() ?? ''
    if (!/^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(tag)) return
    let q = 1
    for (const param of params) {
      const match = /^\s*q\s*=\s*(\d(?:\.\d{0,3})?)\s*$/i.exec(param)
      if (match?.[1] !== undefined) q = Number(match[1])
    }
    if (q > 0 && q <= 1) ranges.push({ tag, q, order })
  })
  return ranges.toSorted((a, b) => b.q - a.q || a.order - b.order).map((range) => range.tag)
}

const languageOf = (tag: string): string => tag.split('-')[0]?.toLowerCase() ?? tag.toLowerCase()

/**
 * Chooses the supported locale for a request, or `fallback`. For each requested tag, in quality order:
 * an exact match (case-insensitive), then the bare language (`id-ID` → `id`), then any supported locale of
 * the same language (`en-GB` → `en-US`).
 */
export function negotiateLocale(header: string | null | undefined, supported: readonly string[], fallback: string): string {
  for (const tag of parseAcceptLanguage(header)) {
    const lower = tag.toLowerCase()
    const exact = supported.find((locale) => locale.toLowerCase() === lower)
    if (exact !== undefined) return exact
    const language = languageOf(tag)
    const bare = supported.find((locale) => locale.toLowerCase() === language)
    if (bare !== undefined) return bare
    const sibling = supported.find((locale) => languageOf(locale) === language)
    if (sibling !== undefined) return sibling
  }
  return fallback
}
