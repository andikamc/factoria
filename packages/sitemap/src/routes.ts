import type { Router } from '@factoria-js/http'
import type { SitemapEntry, SitemapFromRoutesOptions } from './contracts.ts'
import { parseHttpUrl } from './xml.ts'

/** A pattern is static when no segment is a `:param` or a `*` wildcard. */
function isStatic(pattern: string): boolean {
  return pattern.split('/').every((segment) => !segment.startsWith(':') && !segment.startsWith('*'))
}

/**
 * Turns every static GET route of `router` into a sitemap entry. Routes with a param or wildcard are skipped:
 * list their pages yourself as entries, from your data.
 */
export function sitemapFromRoutes(router: Router, options: SitemapFromRoutesOptions): SitemapEntry[] {
  const origin = parseHttpUrl('baseUrl', options.baseUrl).origin
  const include = options.include ?? (() => true)
  return router
    .list()
    .filter((route) => route.method === 'GET' && isStatic(route.pattern) && include(route))
    .map((route) => ({ loc: new URL(route.pattern, origin).href }))
}
