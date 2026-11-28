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
