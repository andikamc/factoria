/** Public types of `@factoria-js/tenancy`. Locked once written: change with an ADR. */
import type { HttpContext } from '@factoria-js/core'
import type { ConnectionConfig } from '@factoria-js/database'

export interface Tenant {
  readonly id: string
  /** Optional per-tenant data (plan, settings). */
  readonly data?: Readonly<Record<string, unknown>>
}

/** Finds the tenant identifier of a request; `undefined` when the request carries none. */
export type TenantResolver = (ctx: HttpContext) => string | undefined

/** Looks a tenant up by identifier; `undefined` for an unknown tenant (→ 404 FCT_E114). */
export type TenantLookup = (identifier: string) => Promise<Tenant | undefined> | Tenant | undefined

export interface TenancyOptions {
  /** Resolvers tried in order: `domain()`, `subdomain()`, `path()`, `header()`. */
  readonly resolvers: readonly TenantResolver[]
  readonly lookup: TenantLookup
  /** Database per tenant: a connection for the tenant, registered lazily as `tenant:<id>`. */
  readonly database?: (tenant: Tenant) => ConnectionConfig
}
