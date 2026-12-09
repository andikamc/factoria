import type { StandardSchemaV1 } from '@factoria-js/core'
import { describeRoutes } from '@factoria-js/http'
import type { RouteDescription, Router } from '@factoria-js/http'
import { isOptional, toJsonSchema } from '@factoria-js/validator'
import type {
  OpenApiDocument,
  OpenApiMediaType,
  OpenApiOperation,
  OpenApiOptions,
  OpenApiParameter,
  OpenApiResponse,
  OpenApiSecurityScheme,
  OpenApiVersion,
  RouteDocs,
  RouteResponseDoc,
} from './contracts.ts'

/** `/users/:id` → `/users/{id}`; an optional `:id?` and a wildcard `*name` become plain path params. */
export function toOpenApiPath(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => (segment.startsWith(':') ? `{${segment.slice(1).replace(/\?$/, '')}}` : segment.startsWith('*') ? `{${segment.slice(1) || 'wildcard'}}` : segment))
    .join('/')
}

const PROBLEM = {
  type: 'object',
  description: 'RFC 9457 Problem Details',
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    detail: { type: 'string' },
    code: { type: 'string' },
    requestId: { type: 'string' },
    errors: { type: 'array', items: { type: 'object', properties: { pointer: { type: 'string' }, detail: { type: 'string' } }, required: ['pointer', 'detail'] } },
  },
  required: ['type', 'title', 'status'],
} as const

function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return typeof value === 'object' && value !== null && '~standard' in value && typeof (value as StandardSchemaV1)['~standard'] === 'object'
}

function resolveSchemaValue(
  value: StandardSchemaV1 | Readonly<Record<string, unknown>>,
  definitions: ReadonlyMap<StandardSchemaV1, string> | undefined,
): unknown {
  if (isStandardSchema(value)) {
    return definitions === undefined ? toJsonSchema(value) : toJsonSchema(value, { definitions })
  }
  return value
}

function omitKeys<T extends object>(value: T, keys: readonly string[]): T {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))) as T
}

/** OpenAPI 3.1 has none of the 3.2 security scheme fields, so a 3.1 document drops them. */
function securitySchemesFor31(schemes: Readonly<Record<string, OpenApiSecurityScheme>>): Record<string, OpenApiSecurityScheme> {
  return Object.fromEntries(
    Object.entries(schemes).map(([name, scheme]): [string, OpenApiSecurityScheme] => {
      const base = omitKeys(scheme, ['oauth2MetadataUrl', 'deprecated'])
      return [name, base.flows === undefined ? base : { ...base, flows: omitKeys(base.flows, ['deviceAuthorization']) }]
    }),
  )
}

function parametersOf(
  schema: StandardSchemaV1 | undefined,
  location: 'path' | 'query',
  pathNames: readonly string[],
  definitions: ReadonlyMap<StandardSchemaV1, string> | undefined,
): OpenApiParameter[] {
  const described =
    schema === undefined
      ? undefined
      : toJsonSchema(schema, definitions === undefined ? { inlineRoot: true } : { definitions, inlineRoot: true })
  const properties = (described?.properties ?? {}) as Record<string, unknown>
  const required = new Set((described?.required ?? []) as string[])
  const names = location === 'path' ? pathNames : Object.keys(properties)
  return names.map((name) => ({
    name,
    in: location,
    // Path parameters are always required in OpenAPI.
    required: location === 'path' ? true : required.has(name),
    schema: properties[name] ?? { type: 'string' },
  }))
}

function readRouteDocs(route: RouteDescription): RouteDocs | undefined {
  const metaDocs = route.meta?.docs
  if (metaDocs !== undefined && typeof metaDocs === 'object' && metaDocs !== null && !Array.isArray(metaDocs)) {
    return metaDocs as RouteDocs
  }
  return undefined
}

function isAliasRoute(route: RouteDescription): boolean {
  const entry = route.entry as unknown as Record<string, unknown>
  const record = route as unknown as Record<string, unknown>
  return entry.alias === true || entry.aliasOf !== undefined || record.alias === true || route.meta?.alias === true
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replaceAll(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**', '\u0000')
    .replaceAll('*', '[^/]*')
    .replaceAll('\u0000', '.*')
  return new RegExp(`^${escaped}$`)
}

function matchesExclude(route: RouteDescription, exclude: OpenApiOptions['exclude']): boolean {
  if (exclude === undefined) return false
  if (typeof exclude === 'function') return exclude(route)
  for (const rule of exclude) {
    if (rule instanceof RegExp) {
      rule.lastIndex = 0
      if (rule.test(route.entry.pattern)) return true
      continue
    }
    if (rule.startsWith('/')) {
      if (rule.includes('*')) {
        if (globToRegExp(rule).test(route.entry.pattern)) return true
      } else if (route.entry.pattern === rule) {
        return true
      }
      continue
    }
    if (route.entry.name === rule || `${route.method} ${route.entry.pattern}` === rule) return true
  }
  return false
}

function defaultMediaSchema(contentType: string): Readonly<Record<string, unknown>> {
  if (contentType === 'application/octet-stream') return { type: 'string', format: 'binary' }
  if (contentType.startsWith('text/')) return { type: 'string' }
  return {}
}

function buildResponseObject(
  doc: RouteResponseDoc,
  definitions: ReadonlyMap<StandardSchemaV1, string> | undefined,
  version: OpenApiVersion,
  fallbackSchema?: StandardSchemaV1,
): OpenApiResponse {
  const contentType = doc.contentType
  const useFallback =
    doc.schema === undefined &&
    fallbackSchema !== undefined &&
    (contentType === undefined || contentType === 'application/json')
  const schemaSource = doc.schema ?? (useFallback ? fallbackSchema : undefined)
  let content: Readonly<Record<string, OpenApiMediaType>> | undefined
  if (schemaSource !== undefined) {
    const mediaType = contentType ?? 'application/json'
    const value = resolveSchemaValue(schemaSource, definitions)
    // OpenAPI 3.2 describes each event of a `text/event-stream` body with `itemSchema`.
    content = { [mediaType]: version === '3.2.0' && mediaType === 'text/event-stream' ? { itemSchema: value } : { schema: value } }
  } else if (contentType !== undefined) {
    content = { [contentType]: { schema: defaultMediaSchema(contentType) } }
  }
  let headers: Readonly<Record<string, { readonly description?: string; readonly required?: boolean; readonly schema?: unknown }>> | undefined
  if (doc.headers !== undefined) {
    headers = Object.fromEntries(
      Object.entries(doc.headers).map(([name, header]) => [
        name,
        {
          ...(header.description === undefined ? {} : { description: header.description }),
          ...(header.required === undefined ? {} : { required: header.required }),
          ...(header.schema === undefined ? {} : { schema: resolveSchemaValue(header.schema, definitions) }),
        },
      ]),
    )
  }
  return {
    description: doc.description,
    ...(version === '3.2.0' && doc.summary !== undefined ? { summary: doc.summary } : {}),
    ...(headers === undefined ? {} : { headers }),
    ...(content === undefined ? {} : { content }),
  }
}

function buildResponses(
  route: RouteDescription,
  docs: RouteDocs | undefined,
  definitions: ReadonlyMap<StandardSchemaV1, string> | undefined,
  version: OpenApiVersion,
): Record<string, OpenApiResponse> {
  const responses: Record<string, OpenApiResponse> = {}
  const custom = docs?.responses
  const hasExplicit2xx = custom !== undefined && Object.keys(custom).some((status) => /^2\d\d$/.test(status))

  if (!hasExplicit2xx) {
    const success = route.method === 'POST' ? '201' : '200'
    responses[success] =
      route.schemas.response === undefined
        ? { description: 'Success' }
        : { description: 'Success', content: { 'application/json': { schema: resolveSchemaValue(route.schemas.response, definitions) } } }
  }

  if (custom !== undefined) {
    for (const [status, entry] of Object.entries(custom)) {
      if ('$ref' in entry && typeof entry.$ref === 'string') {
        responses[status] = { $ref: entry.$ref.startsWith('#/') ? entry.$ref : `#/components/responses/${entry.$ref}` }
        continue
      }
      const doc = entry as RouteResponseDoc
      const isSuccess = /^2\d\d$/.test(status) && status !== '204'
      responses[status] = buildResponseObject(doc, definitions, version, isSuccess ? route.schemas.response : undefined)
    }
  }

  if (responses['422'] === undefined && (route.schemas.params || route.schemas.query || route.schemas.body)) {
    responses['422'] = {
      description: 'Validation failed',
      content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
    }
  }
  if (responses.default === undefined) {
    responses.default = {
      description: 'Error',
      content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
    }
  }
  return responses
}

function buildRequestBody(
  route: RouteDescription,
  docs: RouteDocs | undefined,
  definitions: ReadonlyMap<StandardSchemaV1, string> | undefined,
): OpenApiOperation['requestBody'] {
  const custom = docs?.requestBody
  if (custom !== undefined) {
    const contentType = custom.contentType ?? 'application/json'
    const schemaSource = custom.schema ?? route.schemas.body
    const required = custom.required ?? (isStandardSchema(schemaSource) ? !isOptional(schemaSource) : true)
    const schema =
      schemaSource === undefined
        ? contentType === 'multipart/form-data'
          ? { type: 'object' }
          : {}
        : resolveSchemaValue(schemaSource, definitions)
    return {
      ...(custom.description === undefined ? {} : { description: custom.description }),
      required,
      content: { [contentType]: { schema } },
    }
  }
  if (route.schemas.body === undefined) return undefined
  return {
    required: !isOptional(route.schemas.body),
    content: { 'application/json': { schema: resolveSchemaValue(route.schemas.body, definitions) } },
  }
}

/**
 * Builds an OpenAPI 3.1 document from the router's routes and their schemas. Bodies and
 * responses come from the route's `body` and `response` schemas (plus `meta.docs` overrides),
 * parameters from `params` and `query`, and every operation lists the RFC 9457 problem responses
 * the kernel can send.
 */
export function buildOpenApi(router: Router, options: OpenApiOptions): OpenApiDocument {
  const version: OpenApiVersion = options.openapiVersion ?? '3.1.0'
  const definitions = options.schemas === undefined ? undefined : new Map<StandardSchemaV1, string>(Object.entries(options.schemas).map(([name, s]) => [s, name]))
  const schemas: Record<string, unknown> = { Problem: PROBLEM }
  if (options.schemas !== undefined && definitions !== undefined) {
    for (const [name, s] of Object.entries(options.schemas)) {
      schemas[name] = toJsonSchema(s, { definitions, inlineRoot: true })
    }
  }
  const sharedResponses =
    options.responses === undefined
      ? undefined
      : Object.fromEntries(Object.entries(options.responses).map(([key, doc]) => [key, buildResponseObject(doc, definitions, version)]))

  const paths: Record<string, Record<string, OpenApiOperation>> = {}
  for (const route of describeRoutes(router)) {
    if (route.method === 'HEAD' || route.method === 'OPTIONS') continue
    if (options.includeAliases !== true && isAliasRoute(route)) continue
    const docs = readRouteDocs(route)
    if (docs?.exclude === true) continue
    if (matchesExclude(route, options.exclude)) continue

    const path = toOpenApiPath(route.entry.pattern)
    const pathNames = route.entry.params.map((param) => param.replace(/\?$/, ''))
    const parameters = [
      ...parametersOf(route.schemas.params, 'path', pathNames, definitions),
      ...parametersOf(route.schemas.query, 'query', [], definitions),
    ]
    const requestBody = buildRequestBody(route, docs, definitions)
    const operation: OpenApiOperation = {
      operationId: (route.entry.name ?? `${route.method.toLowerCase()} ${route.entry.pattern}`)
        .replaceAll(/[^A-Za-z0-9]+(.)?/g, (_match, next: string | undefined) => (next ?? '').toUpperCase())
        .replace(/^./, (first) => first.toLowerCase()),
      ...(docs?.summary === undefined ? {} : { summary: docs.summary }),
      ...(docs?.description === undefined ? {} : { description: docs.description }),
      ...(docs?.tags === undefined ? {} : { tags: docs.tags }),
      ...(docs?.security === undefined ? {} : { security: docs.security }),
      ...(route.deprecated || docs?.deprecated === true ? { deprecated: true } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(requestBody === undefined ? {} : { requestBody }),
      responses: buildResponses(route, docs, definitions, version),
    }
    paths[path] ??= {}
    paths[path][route.method.toLowerCase()] = operation
  }
  const is32 = version === '3.2.0'
  return {
    ...(is32 && options.self !== undefined ? { $self: options.self } : {}),
    openapi: version,
    info: { title: options.title, version: options.version, ...(options.description === undefined ? {} : { description: options.description }) },
    ...(options.servers === undefined ? {} : { servers: is32 ? options.servers : options.servers.map(({ name: _name, ...server }) => server) }),
    ...(options.tags === undefined ? {} : { tags: is32 ? options.tags : options.tags.map(({ summary: _summary, parent: _parent, kind: _kind, ...tag }) => tag) }),
    ...(options.security === undefined ? {} : { security: options.security }),
    paths,
    components: {
      schemas,
      ...(options.securitySchemes === undefined ? {} : { securitySchemes: is32 ? options.securitySchemes : securitySchemesFor31(options.securitySchemes) }),
      ...(sharedResponses === undefined ? {} : { responses: sharedResponses }),
    },
  }
}
