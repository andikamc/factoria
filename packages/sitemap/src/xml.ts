import type { ChangeFrequency, LastModified, SitemapEntry, SitemapIndexEntry } from './contracts.ts'

/** sitemaps.org limit: URLs per sitemap file, and sitemaps per index. */
export const MAX_URLS = 50_000
/** sitemaps.org limit: uncompressed bytes per sitemap file. */
export const MAX_BYTES = 50 * 1024 * 1024

const NS_SITEMAP = 'http://www.sitemaps.org/schemas/sitemap/0.9'
const NS_XHTML = 'http://www.w3.org/1999/xhtml'
const NS_IMAGE = 'http://www.google.com/schemas/sitemap-image/1.1'
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>'
const CHANGE_FREQUENCIES: readonly string[] = ['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']
const W3C_DATETIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/
const XML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

/** Escapes `& < > " '` so the value can sit in element text or in a quoted attribute. */
export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char]!)
}

/** True for characters XML 1.0 does not allow at all (C0 controls other than tab, LF and CR, and U+FFFE/U+FFFF). */
function hasInvalidXmlChar(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0xfffe || code === 0xffff) return true
  }
  return false
}

/** Text values must be strings that XML 1.0 can carry. */
function assertText(name: string, value: unknown): string {
  if (typeof value !== 'string' || hasInvalidXmlChar(value)) {
    throw new TypeError(`${name} must be a string of XML-safe characters, got ${JSON.stringify(value)}`)
  }
  return value
}

/** Parses an absolute `http:` or `https:` URL, or throws a `TypeError`. */
export function parseHttpUrl(name: string, value: unknown): URL {
  if (typeof value === 'string' && URL.canParse(value)) {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url
  }
  throw new TypeError(`${name} must be an absolute http(s) URL, got ${JSON.stringify(value)}`)
}

/** A URL value, normalised by the URL parser and escaped for XML. */
function absoluteUrl(name: string, value: unknown): string {
  return escapeXml(parseHttpUrl(name, value).href)
}

/** Formats a `lastmod` value as a W3C datetime, or throws a `TypeError`. */
export function formatLastmod(value: LastModified): string {
  if (typeof value === 'string') {
    if (!W3C_DATETIME.test(value) || Number.isNaN(Date.parse(value))) {
      throw new TypeError(`lastmod must be a W3C datetime string, got "${value}"`)
    }
    return value
  }
  if (value instanceof Temporal.PlainDate) return value.toString()
  const date = value instanceof Temporal.Instant ? new Date(value.epochMilliseconds) : value instanceof Date ? value : undefined
  if (date === undefined || Number.isNaN(date.getTime())) {
    throw new TypeError('lastmod must be a Date, Temporal.Instant, Temporal.PlainDate or W3C datetime string')
  }
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function checkChangefreq(value: unknown): ChangeFrequency {
  if (typeof value !== 'string' || !CHANGE_FREQUENCIES.includes(value)) {
    throw new TypeError(`changefreq must be one of ${CHANGE_FREQUENCIES.join(', ')}, got ${JSON.stringify(value)}`)
  }
  return value as ChangeFrequency
}

function checkPriority(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`priority must be a number from 0.0 to 1.0, got ${JSON.stringify(value)}`)
  }
  return String(value)
}

/** Renders one `<url>` block. Also the validation used by `add()`, so invalid values throw at the call site. */
export function renderUrl(entry: SitemapEntry): string {
  const lines = ['  <url>', `    <loc>${absoluteUrl('loc', entry.loc)}</loc>`]
  if (entry.lastmod !== undefined) lines.push(`    <lastmod>${escapeXml(formatLastmod(entry.lastmod))}</lastmod>`)
  if (entry.changefreq !== undefined) lines.push(`    <changefreq>${checkChangefreq(entry.changefreq)}</changefreq>`)
  if (entry.priority !== undefined) lines.push(`    <priority>${checkPriority(entry.priority)}</priority>`)
  for (const alternate of entry.alternates ?? []) {
    if (typeof alternate.hreflang !== 'string' || alternate.hreflang === '') {
      throw new TypeError(`hreflang must be a non-empty string, got ${JSON.stringify(alternate.hreflang)}`)
    }
    const hreflang = escapeXml(assertText('hreflang', alternate.hreflang))
    lines.push(`    <xhtml:link rel="alternate" hreflang="${hreflang}" href="${absoluteUrl('alternate href', alternate.href)}"/>`)
  }
  for (const image of entry.images ?? []) {
    lines.push('    <image:image>', `      <image:loc>${absoluteUrl('image loc', image.loc)}</image:loc>`)
    if (image.title !== undefined) lines.push(`      <image:title>${escapeXml(assertText('image title', image.title))}</image:title>`)
    lines.push('    </image:image>')
  }
  lines.push('  </url>')
  return lines.join('\n')
}

/** Renders one `<sitemap>` block of an index. Also the validation used by `add()`. */
export function renderIndexEntry(entry: SitemapIndexEntry): string {
  const lines = ['  <sitemap>', `    <loc>${absoluteUrl('loc', entry.loc)}</loc>`]
  if (entry.lastmod !== undefined) lines.push(`    <lastmod>${escapeXml(formatLastmod(entry.lastmod))}</lastmod>`)
  lines.push('  </sitemap>')
  return lines.join('\n')
}

/** Joins the parts of a document and enforces the 50 MB file limit. */
function finish(open: string, body: readonly string[], close: string): string {
  const xml = [XML_DECLARATION, open, ...body, close, ''].join('\n')
  if (Buffer.byteLength(xml, 'utf8') > MAX_BYTES) {
    throw new RangeError(`A sitemap file may be at most ${MAX_BYTES} bytes; split it with splitSitemap() or use fewer URLs.`)
  }
  return xml
}

/** Renders a `<urlset>` document. Namespaces are declared only when a URL uses them. */
export function renderUrlset(entries: readonly SitemapEntry[]): string {
  if (entries.length > MAX_URLS) {
    throw new RangeError(`A sitemap file holds at most ${MAX_URLS} URLs, got ${entries.length}; split it with splitSitemap().`)
  }
  const xhtml = entries.some((entry) => (entry.alternates ?? []).length > 0)
  const image = entries.some((entry) => (entry.images ?? []).length > 0)
  const namespaces = [`xmlns="${NS_SITEMAP}"`]
  if (xhtml) namespaces.push(`xmlns:xhtml="${NS_XHTML}"`)
  if (image) namespaces.push(`xmlns:image="${NS_IMAGE}"`)
  return finish(`<urlset ${namespaces.join(' ')}>`, entries.map(renderUrl), '</urlset>')
}

/** Renders a `<sitemapindex>` document. */
export function renderSitemapIndex(entries: readonly SitemapIndexEntry[]): string {
  if (entries.length > MAX_URLS) {
    throw new RangeError(`A sitemap index lists at most ${MAX_URLS} sitemaps, got ${entries.length}.`)
  }
  return finish(`<sitemapindex xmlns="${NS_SITEMAP}">`, entries.map(renderIndexEntry), '</sitemapindex>')
}
