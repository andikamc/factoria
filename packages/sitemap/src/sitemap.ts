import type {
  Sitemap,
  SitemapEntry,
  SitemapIndex,
  SitemapIndexEntry,
  SitemapSource,
  SplitSitemap,
  SplitSitemapOptions,
  SitemapFile,
} from './contracts.ts'
import { MAX_URLS, parseHttpUrl, renderIndexEntry, renderSitemapIndex, renderUrl, renderUrlset } from './xml.ts'

/**
 * Creates a sitemap builder. `add()` validates each entry at once and returns the same builder, so calls chain.
 * Nothing is fetched: the URLs come from the values you pass in.
 */
export function createSitemap(): Sitemap {
  const list: SitemapEntry[] = []
  const sitemap: Sitemap = {
    get count() {
      return list.length
    },
    get entries() {
      return [...list]
    },
    add(entry) {
      const normalized: SitemapEntry = typeof entry === 'string' ? { loc: entry } : { ...entry }
      renderUrl(normalized)
      list.push(normalized)
      return sitemap
    },
    toXml() {
      return renderUrlset(list)
    },
  }
  return sitemap
}

/** Creates a sitemap index builder: a file that lists child sitemaps. Same rules as `createSitemap()`. */
export function createSitemapIndex(): SitemapIndex {
  const list: SitemapIndexEntry[] = []
  const index: SitemapIndex = {
    get count() {
      return list.length
    },
    add(entry) {
      renderIndexEntry(entry)
      list.push({ ...entry })
      return index
    },
    toXml() {
      return renderSitemapIndex(list)
    },
  }
  return index
}

function entriesOf(source: SitemapSource): readonly SitemapEntry[] {
  return Array.isArray(source) ? source : (source as Sitemap).entries
}

/**
 * Splits entries into files of at most `perFile` URLs and builds the index that lists them. Files are named
 * `sitemap-1.xml`, `sitemap-2.xml`, … and their URLs are `baseUrl` plus the name. Always returns at least one file.
 */
export function splitSitemap(source: SitemapSource, options: SplitSitemapOptions): SplitSitemap {
  const perFile = options.perFile ?? MAX_URLS
  if (!Number.isInteger(perFile) || perFile < 1 || perFile > MAX_URLS) {
    throw new RangeError(`perFile must be an integer from 1 to ${MAX_URLS}, got ${perFile}`)
  }
  const directory = parseHttpUrl('baseUrl', options.baseUrl)
  if (!directory.pathname.endsWith('/')) directory.pathname += '/'
  const entries = entriesOf(source)
  const count = Math.max(1, Math.ceil(entries.length / perFile))
  const files: SitemapFile[] = []
  const children: SitemapIndexEntry[] = []
  for (let part = 0; part < count; part++) {
    const name = `sitemap-${part + 1}.xml`
    files.push({ name, xml: renderUrlset(entries.slice(part * perFile, (part + 1) * perFile)) })
    children.push({ loc: new URL(name, directory).href })
  }
  return { index: renderSitemapIndex(children), files }
}
