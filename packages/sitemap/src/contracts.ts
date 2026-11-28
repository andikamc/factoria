import type { HttpContext } from '@factoria-js/core'
import type { RouteEntry } from '@factoria-js/http'

/** The seven `changefreq` values sitemaps.org allows. */
export type ChangeFrequency = 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never'

/**
 * When a page last changed: a `Date`, a `Temporal.Instant`, a `Temporal.PlainDate`, or a W3C datetime string
 * (`2026-11-10`, `2026-11-10T07:00:00+07:00`). Output is always a W3C datetime.
 */
export type LastModified = Date | Temporal.Instant | Temporal.PlainDate | string

/** An alternate language version of a page (`<xhtml:link rel="alternate">`). */
export interface SitemapAlternate {
  /** Language code such as `en` or `fr-be`. */
  readonly hreflang: string
  /** Absolute http(s) URL of that version. */
  readonly href: string
}

/** An image shown on a page (`<image:image>`). */
export interface SitemapImage {
  /** Absolute http(s) URL of the image. */
  readonly loc: string
  /** Caption text. */
  readonly title?: string
}

/** One URL of a sitemap. A plain string is shorthand for `{ loc }`. */
export interface SitemapEntry {
  /** Absolute http(s) URL of the page. */
  readonly loc: string
  /** When the page last changed. */
  readonly lastmod?: LastModified
  /** How often the page is expected to change. */
  readonly changefreq?: ChangeFrequency
  /** Relative importance, from `0.0` to `1.0`. */
  readonly priority?: number
  /** Alternate language versions of this page. */
  readonly alternates?: readonly SitemapAlternate[]
  /** Images on this page. */
  readonly images?: readonly SitemapImage[]
}

/** One child sitemap of a sitemap index. */
export interface SitemapIndexEntry {
  /** Absolute http(s) URL of the child sitemap file. */
  readonly loc: string
  /** When the child sitemap file last changed. */
  readonly lastmod?: LastModified
}

/** The builder returned by `createSitemap()`. */
export interface Sitemap {
  /** Number of URLs added so far. */
  readonly count: number
  /** A snapshot of the URLs added so far, in order. */
  readonly entries: readonly SitemapEntry[]
  /** Adds a URL. Throws a `TypeError` when a value is invalid, so a bad entry fails where it was added. */
  add(entry: SitemapEntry | string): Sitemap
  /** Renders the `<urlset>` document. Throws a `RangeError` above 50,000 URLs or 50 MB. */
  toXml(): string
}

/** The builder returned by `createSitemapIndex()`. */
export interface SitemapIndex {
  /** Number of child sitemaps added so far. */
  readonly count: number
  /** Adds a child sitemap. Throws a `TypeError` when a value is invalid. */
  add(entry: SitemapIndexEntry): SitemapIndex
  /** Renders the `<sitemapindex>` document. Throws a `RangeError` above 50,000 sitemaps or 50 MB. */
  toXml(): string
}

/** What `splitSitemap()` accepts: plain entries or a `createSitemap()` builder. */
export type SitemapSource = readonly SitemapEntry[] | Sitemap

/** Options of `splitSitemap()`. */
export interface SplitSitemapOptions {
  /** Absolute URL the part files are served from, e.g. `https://example.com/seo`. A trailing slash is optional. */
  readonly baseUrl: string
  /** URLs per file, from 1 to 50,000. Default 50,000. */
  readonly perFile?: number
}

/** One sitemap file produced by `splitSitemap()`. */
export interface SitemapFile {
  /** File name, `sitemap-1.xml`, `sitemap-2.xml`, … */
  readonly name: string
  /** The `<urlset>` document of this file. */
  readonly xml: string
}

/** The result of `splitSitemap()`: an index that lists every file, and the files. */
export interface SplitSitemap {
  /** The `<sitemapindex>` document that points at every file. */
  readonly index: string
  /** Always at least one file, even when there are no entries. */
  readonly files: readonly SitemapFile[]
}

/** Options of `sitemapFromRoutes()`. */
export interface SitemapFromRoutesOptions {
  /** Site origin the route patterns are resolved against, e.g. `https://example.com`. */
  readonly baseUrl: string
  /** Return `false` to leave a static GET route out. Default: every static GET route. */
  readonly include?: (route: RouteEntry) => boolean
}

/** Options of the `sitemap()` plugin. */
export interface SitemapOptions {
  /** Site origin the URLs of the index and the part files are resolved against, e.g. `https://example.com`. */
  readonly baseUrl: string
  /** Where the index, or the single sitemap, is served. Default `/sitemap.xml`. Parts are served beside it as `sitemap-<n>.xml`. */
  readonly path?: string
  /** URLs per file before the set splits into parts, from 1 to 50,000. Default 50,000 (the sitemaps.org limit). */
  readonly perFile?: number
  /**
   * Produces the URLs from your data. Called on every request to `path` and to each part file, so keep it cheap
   * or cache its result yourself. Return a plain array or a `createSitemap()` builder.
   */
  readonly entries: (ctx: HttpContext) => SitemapSource | Promise<SitemapSource>
}
