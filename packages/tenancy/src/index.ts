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
