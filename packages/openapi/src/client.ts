import type { OpenApiDocument, OpenApiOperation } from './contracts.ts'

/** A TypeScript type for a JSON Schema, written out in full (no inference left for the editor). */
export function schemaToType(schema: unknown, indent = ''): string {
  if (schema === null || typeof schema !== 'object') return 'unknown'
  const node = schema as Record<string, unknown>
  if ('const' in node) return JSON.stringify(node.const)
  if (Array.isArray(node.enum)) return node.enum.map((value) => JSON.stringify(value)).join(' | ')
  if (Array.isArray(node.anyOf)) return node.anyOf.map((member) => schemaToType(member, indent)).join(' | ')
  if (typeof node.$ref === 'string') return node.$ref.split('/').at(-1)!
  const types = Array.isArray(node.type) ? node.type : [node.type]
  const parts = types.map((type) => {
    switch (type) {
      case 'string':
        return 'string'
      case 'integer':
      case 'number':
        return 'number'
      case 'boolean':
        return 'boolean'
      case 'null':
        return 'null'
      case 'array':
        return `Array<${schemaToType(node.items, indent)}>`
      case 'object': {
        const properties = (node.properties ?? {}) as Record<string, unknown>
        const required = new Set((node.required ?? []) as string[])
        const keys = Object.keys(properties)
        if (keys.length === 0) {
          if (typeof node.additionalProperties === 'object' && node.additionalProperties !== null) {
            return `Record<string, ${schemaToType(node.additionalProperties, indent)}>`
          }
          return 'Record<string, unknown>'
        }
        const inner = `${indent}  `
        return `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}${required.has(key) ? '' : '?'}: ${schemaToType(properties[key], inner)}`).join('\n')}\n${indent}}`
      }
      default:
        return 'unknown'
    }
  })
  return parts.join(' | ')
}

function pascal(name: string): string {
  return name.replace(/^./, (first) => first.toUpperCase())
}

/**
 * Writes a typed fetch client for the document. Types are precomputed interfaces, so
 * editors do not re-infer every route. Each operation becomes a method named by its operationId.
 */
export function generateClient(document: OpenApiDocument): string {
  const types: string[] = []
  for (const [name, componentSchema] of Object.entries(document.components.schemas)) {
    const tsType = schemaToType(componentSchema)
    types.push(tsType.startsWith('{') ? `export interface ${name} ${tsType}` : `export type ${name} = ${tsType}`)
  }
  const methods: string[] = []
  for (const [path, operations] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(operations) as [string, OpenApiOperation][]) {
      const name = operation.operationId
      const type = pascal(name)
      const pathParams = (operation.parameters ?? []).filter((parameter) => parameter.in === 'path')
      const queryParams = (operation.parameters ?? []).filter((parameter) => parameter.in === 'query')
      const success = Object.entries(operation.responses).find(([status]) => status.startsWith('2'))
      const successEntry =
        success?.[1].$ref !== undefined && success[1].$ref.startsWith('#/components/responses/')
          ? document.components.responses?.[success[1].$ref.slice('#/components/responses/'.length)]
          : success?.[1]
      const responseSchema = successEntry?.content?.['application/json']?.schema
      types.push(`export type ${type}Response = ${responseSchema === undefined ? 'unknown' : schemaToType(responseSchema)}`)
      const args: string[] = []
      if (pathParams.length > 0) {
        types.push(`export interface ${type}Params {\n${pathParams.map((parameter) => `  ${JSON.stringify(parameter.name)}: string | number`).join('\n')}\n}`)
        args.push(`params: ${type}Params`)
      }
      if (operation.requestBody !== undefined) {
        const jsonSchema = operation.requestBody.content['application/json']?.schema
        const bodyType =
          jsonSchema !== undefined
            ? schemaToType(jsonSchema)
            : operation.requestBody.content['multipart/form-data'] !== undefined
              ? 'FormData'
              : 'BodyInit'
        types.push(`export type ${type}Body = ${bodyType}`)
        args.push(`body${operation.requestBody.required ? '' : '?'}: ${type}Body`)
      }
      if (queryParams.length > 0) {
        types.push(`export interface ${type}Query {\n${queryParams.map((parameter) => `  ${JSON.stringify(parameter.name)}${parameter.required ? '' : '?'}: ${schemaToType(parameter.schema)}`).join('\n')}\n}`)
        args.push(`query${queryParams.some((parameter) => parameter.required) ? '' : '?'}: ${type}Query`)
      }
      const url = pathParams.reduce((current, parameter) => current.replace(`{${parameter.name}}`, `\${encodeURIComponent(String(params[${JSON.stringify(parameter.name)}]))}`), path)
      methods.push(
        `    ${name}: (${[...args, 'init?: RequestInit'].join(', ')}): Promise<${type}Response> =>\n` +
          `      call<${type}Response>(${JSON.stringify(method.toUpperCase())}, \`${url}\`, ${queryParams.length > 0 ? 'query' : 'undefined'}, ${operation.requestBody === undefined ? 'undefined' : 'body'}, init),`,
      )
    }
  }
  return `/**
 * Typed client for ${document.info.title} ${document.info.version}. Generated by \`fct generate:client\`;
 * do not edit. Errors throw an ApiError carrying the RFC 9457 problem.
 */
${types.join('\n\n')}

export class ApiError extends Error {
  readonly status: number
  readonly problem: Problem | undefined
  constructor(status: number, problem: Problem | undefined) {
    super(problem?.detail ?? problem?.title ?? \`HTTP \${status}\`)
    this.name = 'ApiError'
    this.status = status
    this.problem = problem
  }
}

export interface ClientOptions {
  readonly baseUrl: string
  readonly headers?: ConstructorParameters<typeof Headers>[0]
  readonly fetch?: typeof fetch
}

export function createClient(options: ClientOptions) {
  const doFetch = options.fetch ?? fetch
  async function call<T>(method: string, path: string, query: object | undefined, body: unknown, init: RequestInit = {}): Promise<T> {
    const url = new URL(path.replace(/^\\//, ''), options.baseUrl.endsWith('/') ? options.baseUrl : \`\${options.baseUrl}/\`)
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value))
    const headers = new Headers(options.headers)
    for (const [key, value] of new Headers(init.headers)) headers.set(key, value)
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData
    if (body !== undefined && !isForm) headers.set('content-type', 'application/json')
    const response = await doFetch(url, { ...init, method, headers, ...(body === undefined ? {} : { body: isForm ? body : JSON.stringify(body) }) })
    const text = await response.text()
    const data: unknown = text === '' ? undefined : JSON.parse(text)
    if (!response.ok) throw new ApiError(response.status, data as Problem | undefined)
    return data as T
  }
  return {
${methods.join('\n')}
  }
}
`
}
