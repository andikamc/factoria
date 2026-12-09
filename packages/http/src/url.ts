import { FactoriaError } from '@factoria-js/core'
import type { RouteEntry } from './contracts.ts'
import { buildRoutePath } from './route-types.ts'
import { withQuery } from './query.ts'
import type { QueryRecord } from './query.ts'

/** Options of `router.url()`. */
export interface UrlOptions {
  /** Query parameters appended in the order given. `null`/`undefined` skip a key; arrays repeat it. */
  readonly query?: QueryRecord
  /** Prefix the path with `baseUrl`, or with the origin of the current request when `baseUrl` is not set. */
  readonly absolute?: boolean
  /** Origin for `absolute` URLs, e.g. `https://example.com`. Used as given, without a trailing slash. */
  readonly baseUrl?: string
}

/**
 * Builds the URL of a named route. Params are percent-encoded; query keys keep their order. An unknown route name
 * or a missing required param raises FCT_E167, a param the route does not have raises it too. With `absolute`,
 * the result starts with `baseUrl` (or the origin of the request in scope when `baseUrl` is unset).
 */
export function buildUrl(
  entries: readonly RouteEntry[],
  name: string,
  params: Readonly<Record<string, string | number | undefined>> = {},
  options: UrlOptions = {},
  origin?: string,
): string {
  let path: string
  try {
    path = buildRoutePath(entries, name, params)
  } catch (error) {
    // Re-coded for the builder: E051 belongs to route(), E167 to router.url().
    if (error instanceof FactoriaError && error.code === 'FCT_E051') {
      throw new FactoriaError('FCT_E167', error.message, { meta: error.meta, cause: error })
    }
    throw error
  }
  const withSearch = options.query === undefined ? path : withQuery(path, options.query)
  if (options.absolute !== true) return withSearch
  const base = options.baseUrl ?? origin
  if (base === undefined) {
    throw new FactoriaError('FCT_E167', `Building the absolute URL of "${name}" needs a baseUrl, or a request in scope.`, { meta: { name } })
  }
  return `${base.replace(/\/+$/, '')}${withSearch}`
}
