# @factoria-js/tenancy

- **Version**: `1.1.0`
- **Directory**: `packages/tenancy`
- **Description**: Factoria multi-tenancy: tenant resolution, tenant-scoped ORM queries, prefixed cache keys, per-tenant databases, worker context and PostgreSQL row level security

## README

# @factoria-js/tenancy

Multi-tenancy that fails closed: code that needs a tenant and has none throws `FCT_E114` (404); a write that names another tenant throws `FCT_E115` (403).

## Resolve the tenant per request

```ts
import { createApp } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { header, path, subdomain, tenancy } from '@factoria-js/tenancy'

const tenants = new Map([['acme', { id: 'acme' }]])

export const app = createApp({
  name: 'portal',
  plugins: [
    http(),
    tenancy({
      resolvers: [subdomain('app.example.com'), path('t'), header('x-tenant')],
      lookup: (id) => tenants.get(id),
    }),
  ],
})
```

Routes that need a tenant use the `tenant` middleware (`use: ['tenant']`) and read `ctx.tenant`. An unknown tenant is a 404. Use the `header()` resolver only behind a gateway that sets the header, because clients can send any value.

## Keep tenants apart

| Layer | Helper | What it does |
|---|---|---|
| ORM, one database | `tenantScoped(Model, 'tenantId')` | Every query filters on the tenant column; `create()` sets it and refuses another tenant's id |
| Cache, locks | `tenantCache(cache)` | Prefixes every key, lock and funnel name with `t:<id>:`; `flush()` is refused |
| Workers | `runAsTenant(id, lookup, work)` | Looks the tenant up again before running a job; refuses unknown tenants and tenant switches |
| Database per tenant | `tenantDatabases(connection)` | One connection per tenant, created on first use |
| PostgreSQL | `enableRowLevelSecurity(db, table)` + `withTenantSession(db, work)` | Row level security on `current_setting('app.tenant_id')`, set per transaction with `SET LOCAL` |

Row level security does not apply to superusers or, without `FORCE`, to the table owner; `enableRowLevelSecurity` forces it, and the app should connect as a plain role.

## Public entry point

`packages/tenancy/src/index.ts`

```ts
/** Public API of `@factoria-js/tenancy`. */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/cache'
import type {} from '@factoria-js/database'
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { currentTenant, domain, enableRowLevelSecurity, header, path, requireTenant, runAsTenant, subdomain, tenancy, tenantCache, tenantDatabases, tenantScoped, withTenantSession } from './tenancy.ts'
```
