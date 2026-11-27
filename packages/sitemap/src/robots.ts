import { parseHttpUrl } from './xml.ts'

/** Options of `robotsTxt()`. */
export interface RobotsTxtOptions {
  /** Absolute http(s) URL of the sitemap, written as a `Sitemap:` line. */
  readonly sitemap: string
  /** Paths to disallow for every crawler, e.g. `['/admin']`. Default none. */
  readonly disallow?: readonly string[]
}

/** Builds a `robots.txt` body that points crawlers at the sitemap. */
export function robotsTxt(options: RobotsTxtOptions): string {
  const lines = ['User-agent: *']
  for (const path of options.disallow ?? []) {
    if (!path.startsWith('/') || /[\r\n]/.test(path)) {
      throw new TypeError(`disallow entries must be paths starting with "/", got ${JSON.stringify(path)}`)
    }
    lines.push(`Disallow: ${path}`)
  }
  lines.push('', `Sitemap: ${parseHttpUrl('sitemap', options.sitemap).href}`, '')
  return lines.join('\n')
}
