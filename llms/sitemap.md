# @factoria-js/sitemap

- **Version**: `1.0.0`
- **Directory**: `packages/sitemap`
- **Description**: Factoria sitemap: sitemap XML from your data, sitemap index and splitting, routes and robots.txt helpers (inspired by spatie/laravel-sitemap)

## README

# @factoria-js/sitemap

Builds sitemap XML from your data. It does not crawl your site: you give it the URLs (from your database, your
routes or your CMS), and it writes valid sitemaps.org XML, splits large sets into files, and serves them.

- **Escaped and validated.** Every value is XML-escaped (`& < > " '`). A `loc` must be an absolute http(s) URL,
  `priority` must be 0.0 to 1.0, and `changefreq` must be one of the seven allowed values. A bad value throws a
  `TypeError` where you add it.
- **Limits.** One file holds at most 50,000 URLs and 50 MB. `splitSitemap()` and the plugin split larger sets.
- **Namespaces only when used.** The xhtml (alternates) and image namespaces are declared only when an entry uses them.

No runtime dependencies. Works with the node, Fastify and Hono drivers.

```ts
import { createSitemap } from '@factoria-js/sitemap'

const xml = createSitemap()
  .add('https://example.com/')
  .add({ loc: 'https://example.com/blog/hello', lastmod: new Date(), changefreq: 'weekly', priority: 0.8 })
  .toXml()
```

## Serving it

The `sitemap()` plugin serves `GET /sitemap.xml` (or `path`) as `application/xml; charset=utf-8`:

```ts
import { http } from '@factoria-js/http'
import { sitemap } from '@factoria-js/sitemap'

const posts: { readonly slug: string; readonly updatedAt: Date }[] = []

export const plugins = [
  http(),
  sitemap({
    baseUrl: 'https://example.com',
    entries: () => posts.map((post) => ({ loc: `https://example.com/blog/${post.slug}`, lastmod: post.updatedAt })),
  }),
]
```

`entries` runs on every request to the sitemap, so cache its result if it queries a large table. When the URLs do not
fit one file, the same path serves a sitemap index and `sitemap-<n>.xml` serves each part.

## Usage

Static routes, plus dynamic pages from your data:

```ts
import { createRouter } from '@factoria-js/http'
import { createSitemap, sitemapFromRoutes, robotsTxt } from '@factoria-js/sitemap'

const router = createRouter()
router.get('/about', () => new Response('about'))

const builder = createSitemap()
for (const entry of sitemapFromRoutes(router, { baseUrl: 'https://example.com' })) {
  builder.add(entry)
}
builder.add({ loc: 'https://example.com/products/42', priority: 0.7 })
const xml = builder.toXml()

const body = robotsTxt({ sitemap: 'https://example.com/sitemap.xml', disallow: ['/admin'] })
```

Large sets: `splitSitemap(entries, { baseUrl, perFile })` returns `{ index, files: [{ name, xml }] }`. Write the files
wherever you host them and serve `index` at the sitemap URL.

## Options

| Option                  | Default          | Meaning                                                                                       |
| ----------------------- | ---------------- | --------------------------------------------------------------------------------------------- |
| `baseUrl` (plugin)      | required         | Site origin the sitemap and its parts are served from, e.g. `https://example.com`.            |
| `path` (plugin)         | `/sitemap.xml`   | Where the index, or the single sitemap, is served. Parts sit beside it as `sitemap-<n>.xml`.  |
| `perFile` (plugin, split) | `50000`        | URLs per file, from 1 to 50,000. Lower it to split earlier.                                   |
| `entries` (plugin)      | required         | Returns the URLs: an array or a `createSitemap()` builder. Called per request.                |
| `include` (routes)      | every static route | Return `false` to leave a static GET route out.                                              |
| `disallow` (robots)     | none             | Paths every crawler must not fetch. Each must start with `/`.                                |

Routes with a `:param` or `*` wildcard are not added: list their pages from your data.

## Notes

- The plugin answers the index and parts from `GET` only. Other methods fall through to your routes.
- A set that fits one file is served as a plain `<urlset>` at `path`, and `sitemap-1.xml` is then a 404.

## Credit

The idea and the shape of this package are inspired by
[spatie/laravel-sitemap](https://github.com/spatie/laravel-sitemap) by [Spatie](https://spatie.be), the sitemap
package for Laravel (MIT licence). `@factoria-js/sitemap` is a separate implementation written for Factoria: no code
was copied. Unlike Spatie's package, it does not crawl: it generates from data you provide.

## Public entry point

`packages/sitemap/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/sitemap`: sitemap XML from your data, a route and plugin integration, and robots.txt.
 * Inspired by spatie/laravel-sitemap (https://github.com/spatie/laravel-sitemap). Generates from data; never crawls.
 */
// Type-only and erased on emit: the module augmentations of these packages must be reachable when this package is built on its own.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/core'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export type { RobotsTxtOptions } from './robots.ts'
export { createSitemap, createSitemapIndex, splitSitemap } from './sitemap.ts'
export { sitemapFromRoutes } from './routes.ts'
export { sitemap } from './plugin.ts'
export { robotsTxt } from './robots.ts'
export { escapeXml } from './xml.ts'
```
