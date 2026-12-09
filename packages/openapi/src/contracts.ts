/** Public types of `@factoria-js/openapi`. Locked once written: change with an ADR. */
import type { StandardSchemaV1 } from '@factoria-js/core'
import type { RouteDescription } from '@factoria-js/http'

/** An OpenAPI document version. `3.1.0` is the default; `3.2.0` is opt-in. */
export type OpenApiVersion = '3.1.0' | '3.2.0'

/** An OpenAPI 3.1 server entry. */
export interface OpenApiServer {
  /** Base URL of the server (absolute or relative). */
  readonly url: string
  /** Optional human-readable description of this server. */
  readonly description?: string
  /** Unique identifier of this server, for tooling that selects one by name. Emitted only for OpenAPI 3.2. */
  readonly name?: string
}

/** A document-level OpenAPI tag with an optional description. */
export interface OpenApiTag {
  /** Tag name referenced by operations. */
  readonly name: string
  /** Description of the tag group shown in API references. */
  readonly description?: string
  /** Short display-friendly name, separate from `name`. Emitted only for OpenAPI 3.2. */
  readonly summary?: string
  /** Name of the parent tag, which nests this tag in a hierarchy. Emitted only for OpenAPI 3.2. */
  readonly parent?: string
  /** Machine-readable category such as `nav`, `badge` or `audience`. Emitted only for OpenAPI 3.2. */
  readonly kind?: string
}

/** An OpenAPI 3.1 security scheme in `components.securitySchemes`. */
export interface OpenApiSecurityScheme {
  /** Scheme kind. */
  readonly type: 'http' | 'apiKey' | 'oauth2' | 'openIdConnect'
  /** Human-readable explanation of the authentication scheme. */
  readonly description?: string
  /** HTTP authentication scheme name (e.g. `'bearer'`, `'basic'`), for `type: 'http'`. */
  readonly scheme?: string
  /** Bearer token format hint (e.g. `'JWT'`), for `scheme: 'bearer'`. */
  readonly bearerFormat?: string
  /** Header, query, or cookie parameter name, for `type: 'apiKey'`. */
  readonly name?: string
  /** Location of the API key, for `type: 'apiKey'`. */
  readonly in?: 'header' | 'query' | 'cookie'
  /** OAuth2 flow definitions, for `type: 'oauth2'`. OpenAPI 3.2 adds the `deviceAuthorization` flow, which is dropped for 3.1. */
  readonly flows?: Readonly<Record<string, unknown>>
  /** OpenID Connect discovery URL, for `type: 'openIdConnect'`. */
  readonly openIdConnectUrl?: string
  /** OAuth 2.0 Authorization Server Metadata URL (RFC 8414), for `type: 'oauth2'`. Emitted only for OpenAPI 3.2. */
  readonly oauth2MetadataUrl?: string
  /** Marks the scheme deprecated. Emitted only for OpenAPI 3.2. */
  readonly deprecated?: boolean
}

/** Maps security scheme names to required scopes (empty array for non-OAuth schemes). */
export type OpenApiSecurityRequirement = Readonly<Record<string, readonly string[]>>

/** A media type entry in `requestBody.content` or `responses[status].content`. */
export interface OpenApiMediaType {
  /** JSON Schema describing the payload. */
  readonly schema?: unknown
  /** JSON Schema of one event of a `text/event-stream` response. Emitted only for OpenAPI 3.2. */
  readonly itemSchema?: unknown
}

/** A response header entry in an OpenAPI response object. */
export interface OpenApiHeader {
  /** Human-readable explanation of the header. */
  readonly description?: string
  /** Whether the header is always sent. */
  readonly required?: boolean
  /** Standard Schema or raw JSON Schema describing the header value. */
  readonly schema?: StandardSchemaV1 | Readonly<Record<string, unknown>>
}

/** An OpenAPI 3.1 response object or `$ref` to `components.responses`. */
export interface OpenApiResponse {
  /** `$ref` pointer (e.g. `'#/components/responses/Unauthorized'`), when referencing a shared response. */
  readonly $ref?: string
  /** Human-readable description of the response. */
  readonly description?: string
  /** Short summary of the response. Emitted only for OpenAPI 3.2. */
  readonly summary?: string
  /** Response headers keyed by header name. */
  readonly headers?: Readonly<Record<string, { readonly description?: string; readonly required?: boolean; readonly schema?: unknown }>>
  /** Media types returned for this status. */
  readonly content?: Readonly<Record<string, OpenApiMediaType>>
}

/** Request body documentation attached to `RouteDocs`. */
export interface RouteRequestBodyDoc {
  /** Whether the request body is required. Defaults to `true` (or `!isOptional(schema)` for a Standard Schema). */
  readonly required?: boolean
  /** Media type (e.g. `'multipart/form-data'`, `'application/json'`). Defaults to `'application/json'`. */
  readonly contentType?: string
  /** Standard Schema or raw JSON Schema describing the body. */
  readonly schema?: StandardSchemaV1 | Readonly<Record<string, unknown>>
  /** Optional description of the request body. */
  readonly description?: string
}

/** Per-status response documentation used in `RouteDocs.responses` and `OpenApiOptions.responses`. */
export interface RouteResponseDoc {
  /** Human-readable explanation of this response. */
  readonly description: string
  /** Short summary of this response, shown next to its status. Emitted only for OpenAPI 3.2. */
  readonly summary?: string
  /** Media type (e.g. `'text/csv'`, `'application/octet-stream'`). Defaults to `'application/json'` when `schema` is given. */
  readonly contentType?: string
  /** Standard Schema or raw JSON Schema describing the response body. */
  readonly schema?: StandardSchemaV1 | Readonly<Record<string, unknown>>
  /** Optional response headers documented for this status. */
  readonly headers?: Readonly<Record<string, OpenApiHeader>>
}

/** Per-route OpenAPI documentation attached under `RouteOptions.meta.docs`. */
export interface RouteDocs {
  /** Short operation summary. */
  readonly summary?: string
  /** Detailed operation description. */
  readonly description?: string
  /** Tag names grouping this operation. */
  readonly tags?: readonly string[]
  /** Per-operation security override (`[]` marks a route public when document-level `security` is set). */
  readonly security?: readonly OpenApiSecurityRequirement[]
  /** Request body override (e.g. for `multipart/form-data` uploads). */
  readonly requestBody?: RouteRequestBodyDoc
  /** Per-status responses (e.g. `'201'`, `'202'`, `'204'`, `'404'`, or `{ $ref: '#/components/responses/...' }`). */
  readonly responses?: Readonly<Record<string, RouteResponseDoc | { readonly $ref: string }>>
  /** Marks the operation deprecated in OpenAPI. */
  readonly deprecated?: boolean
  /** Excludes this route from the generated OpenAPI document. */
  readonly exclude?: boolean
}

/** An OpenAPI 3.1 or 3.2 document; only the parts this package writes are typed. */
export interface OpenApiDocument {
  /** Self-assigned URI of the document, the base for its relative references. Emitted only for OpenAPI 3.2. */
  readonly $self?: string
  readonly openapi: OpenApiVersion
  readonly info: { readonly title: string; readonly version: string; readonly description?: string }
  readonly servers?: readonly OpenApiServer[]
  readonly tags?: readonly OpenApiTag[]
  readonly security?: readonly OpenApiSecurityRequirement[]
  readonly paths: Readonly<Record<string, Readonly<Record<string, OpenApiOperation>>>>
  readonly components: {
    readonly schemas: Readonly<Record<string, unknown>>
    readonly securitySchemes?: Readonly<Record<string, OpenApiSecurityScheme>>
    readonly responses?: Readonly<Record<string, OpenApiResponse>>
  }
}

/** One HTTP operation in an OpenAPI 3.1 document. */
export interface OpenApiOperation {
  readonly operationId: string
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  readonly security?: readonly OpenApiSecurityRequirement[]
  readonly deprecated?: boolean
  readonly parameters?: readonly OpenApiParameter[]
  readonly requestBody?: {
    readonly description?: string
    readonly required: boolean
    readonly content: Readonly<Record<string, OpenApiMediaType>>
  }
  readonly responses: Readonly<Record<string, OpenApiResponse>>
}

/** One path or query parameter in an OpenAPI operation. */
export interface OpenApiParameter {
  readonly name: string
  readonly in: 'path' | 'query'
  readonly required: boolean
  readonly schema: unknown
}

/** Options accepted by `buildOpenApi()`. */
export interface OpenApiOptions {
  readonly title: string
  /** API version (semver), used by `fct openapi:diff`. */
  readonly version: string
  readonly description?: string
  /** Server URLs listed at the top level of the document. */
  readonly servers?: readonly OpenApiServer[]
  /** Tag definitions with optional descriptions. */
  readonly tags?: readonly OpenApiTag[]
  /** Security schemes registered in `components.securitySchemes`. */
  readonly securitySchemes?: Readonly<Record<string, OpenApiSecurityScheme>>
  /** Default security requirements applied across operations. */
  readonly security?: readonly OpenApiSecurityRequirement[]
  /** Shared response definitions placed in `components.responses`. */
  readonly responses?: Readonly<Record<string, RouteResponseDoc>>
  /** Named schemas registered in `components.schemas` and referenced via `$ref`. */
  readonly schemas?: Readonly<Record<string, StandardSchemaV1>>
  /** Excludes routes matching path/name patterns, regular expressions, or a predicate. */
  readonly exclude?: readonly (string | RegExp)[] | ((route: RouteDescription) => boolean)
  /** Include alias routes (skipped by default when flagged on route info). Default `false`. */
  readonly includeAliases?: boolean
  /** OpenAPI version of the output. Default `'3.1.0'`; `'3.2.0'` emits the 3.2-only fields. */
  readonly openapiVersion?: OpenApiVersion
  /** Self-assigned URI of the document, emitted as `$self` for OpenAPI 3.2 only. */
  readonly self?: string
}

/** Options accepted by `openapi()` plugin. */
export interface OpenApiPluginOptions extends OpenApiOptions {
  /** Default `/docs` (`/docs/openapi.json` for the JSON). */
  readonly path?: string
  /** Serve `/docs` outside the `local` environment too. Default false. */
  readonly serveInProduction?: boolean
}

/** Options accepted by `renderOpenApiHtml()`. */
export interface RenderOpenApiHtmlOptions {
  /** Page `<title>` and heading; defaults to `document.info.title`. */
  readonly title?: string
}

/** Output of `renderOpenApiHtml()`, including SHA-256 hashes for strict CSP headers. */
export interface OpenApiHtmlResult {
  /** Self-contained HTML document. */
  readonly html: string
  /** SHA-256 CSP source tokens (`'sha256-…'`) for inline `<style>` blocks. */
  readonly styleHashes: readonly string[]
  /** SHA-256 CSP source tokens (`'sha256-…'`) for inline executable `<script>` blocks. */
  readonly scriptHashes: readonly string[]
  /** Ready-to-use strict `Content-Security-Policy` header allowing only these inline blocks. */
  readonly csp: string
}

/** One finding of `diffOpenApi`. */
export interface ApiChange {
  readonly breaking: boolean
  /** Stable rule id, e.g. `response-property-removed`. */
  readonly rule: string
  /** `GET /users/{id}` plus the JSON pointer of the change. */
  readonly where: string
  readonly message: string
}
