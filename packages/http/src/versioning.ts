import { FactoriaError } from '@factoria-js/core'
import type { ApiVersioningOptions } from './contracts.ts'
import { createRouteMatcher, matchRoute } from './pattern.ts'
import type { CompiledPattern, MatchResult, RouteMatcher } from './pattern.ts'

const DEFAULT_HEADER = 'API-Version'

/** The `apiVersioning` option after defaults are applied. `undefined` when versioning is off. */
export interface ResolvedVersioning {
  /** Lowercased request header name. */
  readonly header: string
  readonly query: string | undefined
  readonly mediaTypeParam: string | undefined
  readonly path: boolean
  readonly default: string | undefined
  readonly supported: ReadonlySet<string> | undefined
  /** Deprecation headers per version, resolved once at boot. A version with none has no entry. */
  readonly deprecation: ReadonlyMap<string, readonly (readonly [string, string])[]>
}

/** Where a request's version came from. */
export type VersionSource = 'query' | 'header' | 'media-type' | 'path' | 'default' | 'none'

/** The version a request asked for, and the pathname routes are matched against. */
export interface ResolvedRequestVersion {
  readonly version: string | undefined
  readonly source: VersionSource
  /** The version segment is removed when the version came from the path. */
  readonly pathname: string
}

/** A route as the version matcher sees it. */
export interface VersionedRoute {
  readonly method: string
  readonly compiled: CompiledPattern
  readonly options: { readonly version?: string }
}

/**
 * Validates the `apiVersioning` option and resolves its defaults. Throws FCT_E048 for a `deprecatedAt`,
 * `sunset` or `link` that is not a valid date or URL.
 */
export function resolveVersioning(options: ApiVersioningOptions | undefined): ResolvedVersioning | undefined {
  if (options === undefined) return undefined
  const deprecation = new Map<string, readonly (readonly [string, string])[]>()
  for (const [version, settings] of Object.entries(options.deprecated ?? {})) {
    const headers: [string, string][] = []
    if (settings.deprecatedAt !== undefined) {
      const at = Date.parse(settings.deprecatedAt)
      if (!Number.isFinite(at)) {
        throw new FactoriaError('FCT_E048', `apiVersioning.deprecated["${version}"].deprecatedAt "${settings.deprecatedAt}" is not a valid date.`)
      }
      headers.push(['deprecation', `@${Math.floor(at / 1000)}`])
    }
    if (settings.sunset !== undefined) {
      const sunset = Date.parse(settings.sunset)
      if (!Number.isFinite(sunset)) {
        throw new FactoriaError('FCT_E048', `apiVersioning.deprecated["${version}"].sunset "${settings.sunset}" is not a valid date.`)
      }
      headers.push(['sunset', new Date(sunset).toUTCString()])
    }
    if (settings.link !== undefined) {
      let href: string
      try {
        href = new URL(settings.link).href
      } catch {
        throw new FactoriaError('FCT_E048', `apiVersioning.deprecated["${version}"].link "${settings.link}" is not a valid URL.`)
      }
      headers.push(['link', `<${href}>; rel="deprecation"; type="text/html"`])
    }
    deprecation.set(version, headers)
  }
  return {
    header: (options.header ?? DEFAULT_HEADER).toLowerCase(),
    query: options.query,
    mediaTypeParam: options.mediaTypeParam,
    path: options.path === true,
    default: options.default,
    supported: options.supported === undefined ? undefined : new Set(options.supported),
    deprecation,
  }
}

/**
 * Reads the requested version of one request, in the order query, header, media-type parameter, path, default.
 * A blank value counts as absent. The path source takes only a `v<digits>` first segment (`/v2/users`), so a
 * numeric resource id such as `/42` is never read as a version.
 */
export function readRequestVersion(settings: ResolvedVersioning, url: URL, headers: Headers): ResolvedRequestVersion {
  const fromQuery = settings.query === undefined ? null : url.searchParams.get(settings.query)
  if (fromQuery !== null && fromQuery.trim() !== '') {
    return { version: fromQuery.trim(), source: 'query', pathname: url.pathname }
  }
  const fromHeader = headers.get(settings.header)
  if (fromHeader !== null && fromHeader.trim() !== '') {
    return { version: fromHeader.trim(), source: 'header', pathname: url.pathname }
  }
  if (settings.mediaTypeParam !== undefined) {
    const accept = headers.get('accept') ?? ''
    const param = settings.mediaTypeParam.replaceAll(/[^A-Za-z0-9_-]/g, '')
    const match = new RegExp(`;\\s*${param}=([^;,\\s]+)`, 'i').exec(accept)
    if (match?.[1] !== undefined) return { version: match[1], source: 'media-type', pathname: url.pathname }
  }
  if (settings.path) {
    const match = /^\/v(\d+)(\/.*)?$/.exec(url.pathname)
    if (match?.[1] !== undefined) return { version: match[1], source: 'path', pathname: match[2] ?? '/' }
  }
  if (settings.default !== undefined) return { version: settings.default, source: 'default', pathname: url.pathname }
  return { version: undefined, source: 'none', pathname: url.pathname }
}

/**
 * Matches a request among the routes of its version. A versioned request first tries the routes of that version;
 * when none matches the path, unversioned routes serve it, so a route that does not change between versions
 * needs no copies. An unversioned request sees only unversioned routes.
 */
export function matchVersioned<T extends VersionedRoute>(
  table: readonly T[],
  method: string,
  path: readonly string[],
  version: string | undefined,
): MatchResult<T> {
  const exact = matchRoute(
    table.filter((route) => route.options.version === version),
    method,
    path,
  )
  if (exact.type === 'match' || version === undefined) return exact
  const unversioned = matchRoute(
    table.filter((route) => route.options.version === undefined),
    method,
    path,
  )
  return unversioned.type === 'match' ? unversioned : exact
}

/**
 * Builds the matchers of `matchVersioned` once at boot: one per declared version, plus one for unversioned routes.
 * `match` returns exactly what `matchVersioned` returns for the same table and version.
 */
export function createVersionedMatcher<T extends VersionedRoute>(table: readonly T[]): {
  match(method: string, path: readonly string[], version: string | undefined): MatchResult<T>
} {
  const byVersion = new Map<string, RouteMatcher<T>>()
  const versions = new Set<string>()
  for (const route of table) {
    if (route.options.version !== undefined) versions.add(route.options.version)
  }
  for (const version of versions) {
    byVersion.set(version, createRouteMatcher(table.filter((route) => route.options.version === version)))
  }
  const unversioned = createRouteMatcher(table.filter((route) => route.options.version === undefined))
  // A version no route declares matches only unversioned routes, the same as `table.filter` on an empty bucket.
  const none = createRouteMatcher<T>([])

  return {
    match(method, path, version) {
      const exact = (version === undefined ? unversioned : (byVersion.get(version) ?? none)).match(method, path)
      if (exact.type === 'match' || version === undefined) return exact
      const fallback = unversioned.match(method, path)
      return fallback.type === 'match' ? fallback : exact
    },
  }
}

/**
 * Boot check: every version a route declares must be in `supported` when that list is set, and `default` must be
 * one of the declared versions. Throws FCT_E011 otherwise.
 */
export function assertSupportedVersions(settings: ResolvedVersioning, declared: readonly string[]): void {
  if (declared.length === 0) return
  for (const version of declared) {
    if (settings.supported !== undefined && !settings.supported.has(version)) {
      throw new FactoriaError('FCT_E011', `Invalid apiVersioning: route version "${version}" is not in apiVersioning.supported.`, { meta: { version } })
    }
  }
  if (settings.default !== undefined && !declared.includes(settings.default)) {
    throw new FactoriaError('FCT_E011', `Invalid apiVersioning: default "${settings.default}" is not the version of any route.`, { meta: { version: settings.default } })
  }
}

/** The 400 FCT_E147 error for a version no route serves; it lists the versions that are served. */
export function unsupportedVersion(version: string, served: readonly string[]): FactoriaError {
  return new FactoriaError(
    'FCT_E147',
    `The API version "${version}" is not supported. Served versions: ${served.length === 0 ? 'none' : served.join(', ')}.`,
    { status: 400, expose: true, meta: { version, served } },
  )
}
