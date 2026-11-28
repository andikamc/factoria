import { definePlugin } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Router } from '@factoria-js/http'
import type { SitemapOptions, SitemapSource } from './contracts.ts'
import { splitSitemap } from './sitemap.ts'
import { MAX_URLS, parseHttpUrl } from './xml.ts'

const DEFAULT_PATH = '/sitemap.xml'
const XML_HEADERS = { 'content-type': 'application/xml; charset=utf-8' }
const TEXT_HEADERS = { 'content-type': 'text/plain; charset=utf-8' }
const PART_NAME = /^sitemap-([1-9]\d*)\.xml$/

/** The part number of a `sitemap-<n>.xml` next to `path`, or `undefined` for any other request. */
function partNumber(pathname: string, directory: string): number | undefined {
  if (!pathname.startsWith(directory)) return undefined
  const match = PART_NAME.exec(pathname.slice(directory.length))
  return match === null ? undefined : Number(match[1])
}

/** Builds the files from the source. One file is served at `path` itself; more than one is served as an index. */
async function build(options: SitemapOptions, ctx: HttpContext, baseUrl: string) {
  const source: SitemapSource = await options.entries(ctx)
  return splitSitemap(source, { baseUrl, perFile: options.perFile ?? MAX_URLS })
}

const sitemapPlugin = definePlugin<SitemapOptions>({
  name: '@factoria-js/sitemap',
  boot({ hooks, extend, config }) {
    const path = config.path ?? DEFAULT_PATH
    const url = parseHttpUrl('baseUrl', config.baseUrl)
    const location = new URL(path, url.origin)
    const directory = location.pathname.slice(0, location.pathname.lastIndexOf('/') + 1)
    const directoryUrl = new URL(directory, url.origin).href

    extend.router((router: Router) => {
      router.get(path, async (ctx) => {
        const set = await build(config, ctx, directoryUrl)
        const single = set.files.length === 1
        // Entries that fit one file are the file itself; a larger set is the index that lists the part files.
        return new Response(single ? set.files[0]!.xml : set.index, { headers: XML_HEADERS })
      })
    })

    hooks.intercept('http:request', async (ctx) => {
      if (ctx.method !== 'GET') return undefined
      const part = partNumber(ctx.url.pathname, directory)
      if (part === undefined) return undefined
      const set = await build(config, ctx, directoryUrl)
      const file = set.files[part - 1]
      // A single-file set has no parts: `sitemap-1.xml` is only served when the set is split.
      if (set.files.length === 1 || file === undefined) return new Response('Not Found', { status: 404, headers: TEXT_HEADERS })
      return new Response(file.xml, { headers: XML_HEADERS })
    })
  },
})

/**
 * The `@factoria-js/sitemap` plugin: serves `/sitemap.xml` (or `path`) built from your `entries` function. When the URLs
 * exceed one file, the same path serves the index and `sitemap-<n>.xml` serves each part. No crawling: the data is yours.
 */
export function sitemap(options: SitemapOptions) {
  return sitemapPlugin(options)
}
