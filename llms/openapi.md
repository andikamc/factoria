# @factoria-js/openapi

- **Version**: `1.3.0`
- **Directory**: `packages/openapi`
- **Description**: Factoria OpenAPI: a 3.1 document from route schemas, dev-only /docs, a typed client generator and a breaking-change check

## README

# @factoria-js/openapi

An OpenAPI 3.1 document built from the route schemas you already have, a strict-CSP HTML reference renderer, a typed client generator, and a check that a release does not break clients.

## 1. Use it

```ts
import { createApp } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { openapi } from '@factoria-js/openapi'

export const app = createApp({
  name: 'billing',
  plugins: [
    http(),
    openapi({
      title: 'Billing API',
      version: '1.4.0',
      servers: [{ url: 'https://api.billing.internal', description: 'Production' }],
      tags: [{ name: 'Invoices', description: 'Invoice queries and exports' }],
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      security: [{ bearerAuth: [] }],
    }),
  ],
})
```

- `/docs` and `/docs/openapi.json` are served only when the app runs in `local`, unless `serveInProduction: true`.
- Parameters come from `params` and `query` schemas, bodies from `body`, responses from `response`, plus RFC 9457 problem responses (`422` for validation, `default` for errors).
- Validator schemas are described with `toJsonSchema()` from `@factoria-js/validator`. Use `.describe(text)` for property descriptions and pass `schemas: { Name: Schema }` in `OpenApiOptions` to emit `$ref`s into `components.schemas`. Custom `refine()` checks and `transform()`s cannot be expressed and are left out.

## 2. Route metadata, exclusions, and HTML reference

Attach `RouteDocs` under `meta.docs` on any route for summaries, descriptions, tags, per-route `security` overrides, multiple status codes (`201`/`202`/`204`), non-JSON responses (`text/csv`, `application/octet-stream`), `multipart/form-data` request bodies, or per-route deprecation/exclusion. Alias routes (`RouteOptions.aliases`) are skipped by default unless `includeAliases: true`. Use `exclude` with path strings/globs, `RegExp` patterns, or a predicate to omit internal routes.

```ts
import { createRouter } from '@factoria-js/http'
import { buildOpenApi, renderOpenApiHtml } from '@factoria-js/openapi'
import type { RouteDocs } from '@factoria-js/openapi'
import { schema } from '@factoria-js/validator'

const Invoice = schema.object({ id: schema.string().describe('Invoice id') })
const router = createRouter()

router.get(
  '/invoices/:id/csv',
  {
    name: 'invoices.csv',
    params: schema.object({ id: schema.string() }),
    meta: {
      docs: {
        summary: 'Download invoice CSV',
        tags: ['Invoices'],
        responses: { 200: { description: 'CSV export', contentType: 'text/csv' } },
      } satisfies RouteDocs,
    },
  },
  () => '',
)

const doc = buildOpenApi(router, {
  title: 'Billing API',
  version: '1.4.0',
  schemas: { Invoice },
  exclude: ['/ops/**', /^\/internal\//],
})
const { html, csp, scriptHashes, styleHashes } = renderOpenApiHtml(doc)
void html
void csp
void scriptHashes
void styleHashes
```

`renderOpenApiHtml()` returns `{ html, styleHashes, scriptHashes, csp }` with no external assets, inline event handlers, or inline `style` attributes, so apps can serve the page under a strict `Content-Security-Policy` header (`default-src 'none'; style-src 'sha256-…'; script-src 'sha256-…'`).

## 3. OpenAPI 3.2

The default output stays OpenAPI `3.1.0`. Pass `openapiVersion: '3.2.0'` to emit the 3.2 fields: `$self` (from `self`), server `name`, tag `summary`, `parent` and `kind`, response `summary`, `itemSchema` for `text/event-stream` responses, and the security scheme fields `oauth2MetadataUrl`, `deprecated` and the `deviceAuthorization` flow. Under `3.1.0` these fields are never emitted.

```ts
import { buildOpenApi } from '@factoria-js/openapi'
import { createRouter } from '@factoria-js/http'

const router = createRouter()
const doc = buildOpenApi(router, {
  title: 'Billing API',
  version: '1.4.0',
  openapiVersion: '3.2.0',
  self: 'https://api.billing.internal/openapi.json',
  servers: [{ name: 'prod', url: 'https://api.billing.internal' }],
  tags: [
    { name: 'external', summary: 'External', kind: 'audience' },
    { name: 'partner', summary: 'Partner', parent: 'external', kind: 'audience' },
  ],
})
void doc
```

The `query` path item and `additionalOperations` are not emitted: the HTTP router does not accept the `QUERY` method yet.

`fct generate:openapi --openapi-version 3.2.0` writes the 3.2 document; `fct openapi:diff` and `--check` work for both versions.

## 4. Commands

| Command | Does |
|---|---|
| `fct generate:openapi [--out openapi.json] [--html docs.html] [--check]` | Writes the JSON document and optional HTML reference; `--check` exits non-zero when committed files differ |
| `fct generate:client [--out client.ts]` | Writes a `fetch` client with precomputed types (plain interfaces, no inference at edit time) |
| `fct openapi:diff --base released.json [--head new.json]` | Lists changes; exits 1 with `FCT_E117` when a change breaks clients and the major version did not increase |

Breaking rules: a removed operation, response field or enum value, a response field that may now be missing, a new required request field or parameter, and a narrowed request type or widened response type. Added operations and optional fields are not breaking.

## 4. The generated client

<!-- no-test -->
```ts
import { createClient } from './client.ts'

const api = createClient({ baseUrl: 'https://billing.internal' })
const invoice = await api.invoicesShow({ id: 42 }) // typed response; a wrong field is a tsc error
```

Errors throw `ApiError` with the status and the RFC 9457 problem.

## Public entry point

`packages/openapi/src/index.ts`

```ts
/** Public API of `@factoria-js/openapi`. */
export type * from './contracts.ts'
export { generateClient, schemaToType } from './client.ts'
export { breakingAllowed, diffOpenApi, majorOf } from './diff.ts'
export { buildOpenApi, toOpenApiPath } from './document.ts'
export { renderOpenApiHtml } from './html.ts'
export { openapi } from './plugin.ts'
```
