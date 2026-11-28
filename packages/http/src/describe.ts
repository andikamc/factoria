import type { StandardSchemaV1 } from '@factoria-js/core'
import type { HttpMethod, RouteEntry, Router } from './contracts.ts'
import { mountedRoutes } from './router.ts'

/** A route with its schemas, for tools that describe the API (OpenAPI, typed clients). */
export interface RouteDescription {
  readonly entry: RouteEntry
  readonly method: HttpMethod
  readonly schemas: { readonly params?: StandardSchemaV1; readonly query?: StandardSchemaV1; readonly body?: StandardSchemaV1; readonly response?: StandardSchemaV1 }
  readonly deprecated: boolean
  /** Frozen copy of the route's `meta` option, when set. */
  readonly meta?: Readonly<Record<string, unknown>>
}

/** Every mounted route of `router` with its validation schemas, in match order. */
export function describeRoutes(router: Router): readonly RouteDescription[] {
  return mountedRoutes(router).map((mounted) => {
    const options = mounted.options
    const schemas: { -readonly [K in keyof RouteDescription['schemas']]: StandardSchemaV1 } = {}
    for (const part of ['params', 'query', 'body', 'response'] as const) {
      const schema = options[part]
      if (schema !== undefined && typeof (schema as StandardSchemaV1)['~standard'] === 'object') schemas[part] = schema as StandardSchemaV1
    }
    return {
      entry: mounted.entry,
      method: mounted.method,
      schemas,
      deprecated: options.deprecated !== undefined,
      ...(options.meta === undefined ? {} : { meta: Object.freeze({ ...options.meta }) }),
    }
  })
}
