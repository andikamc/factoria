import type { ApiChange, OpenApiDocument, OpenApiOperation } from './contracts.ts'

type Schema = Record<string, unknown>

function asSchema(value: unknown): Schema {
  return value !== null && typeof value === 'object' ? (value as Schema) : {}
}

function typesOf(schema: Schema): readonly string[] {
  return Array.isArray(schema.type) ? (schema.type as string[]) : typeof schema.type === 'string' ? [schema.type] : []
}

function resolveRef(schema: Schema, doc: OpenApiDocument, seen = new Set<string>()): Schema {
  const ref = typeof schema.$ref === 'string' ? schema.$ref : undefined
  if (ref === undefined || !ref.startsWith('#/components/schemas/') || seen.has(ref)) return schema
  seen.add(ref)
  const target = doc.components.schemas[ref.slice('#/components/schemas/'.length)]
  return target === undefined ? schema : resolveRef(asSchema(target), doc, seen)
}

/**
 * Compares two schemas in one direction. `direction` says who must keep working:
 * - `response`: the server sends it, so removing a field or widening a type breaks clients;
 * - `request`: clients send it, so a new required field or a narrower type breaks clients.
 */
function compareSchema(
  rawBase: Schema,
  rawHead: Schema,
  baseDoc: OpenApiDocument,
  headDoc: OpenApiDocument,
  direction: 'request' | 'response',
  where: string,
  out: ApiChange[],
): void {
  const base = resolveRef(rawBase, baseDoc)
  const head = resolveRef(rawHead, headDoc)
  const baseTypes = typesOf(base)
  const headTypes = typesOf(head)
  if (baseTypes.length > 0 && headTypes.length > 0) {
    const lost = baseTypes.filter((type) => !headTypes.includes(type) && !(type === 'number' && headTypes.includes('integer')) && !(type === 'integer' && headTypes.includes('number')))
    const gained = headTypes.filter((type) => !baseTypes.includes(type))
    if (direction === 'request' && lost.length > 0) out.push({ breaking: true, rule: 'request-type-narrowed', where, message: `accepts no longer ${lost.join(', ')}` })
    if (direction === 'response' && gained.length > 0) out.push({ breaking: true, rule: 'response-type-widened', where, message: `may now return ${gained.join(', ')}` })
    if (direction === 'response' && lost.length > 0 && gained.length === 0) out.push({ breaking: false, rule: 'response-type-narrowed', where, message: `no longer returns ${lost.join(', ')}` })
  }
  const baseEnum = Array.isArray(base.enum) ? base.enum : undefined
  const headEnum = Array.isArray(head.enum) ? head.enum : undefined
  if (baseEnum !== undefined && headEnum !== undefined) {
    const removed = baseEnum.filter((value) => !headEnum.includes(value))
    const added = headEnum.filter((value) => !baseEnum.includes(value))
    if (direction === 'request' && removed.length > 0) out.push({ breaking: true, rule: 'request-enum-value-removed', where, message: `no longer accepts ${removed.map((value) => JSON.stringify(value)).join(', ')}` })
    if (direction === 'response' && added.length > 0) out.push({ breaking: true, rule: 'response-enum-value-added', where, message: `may now return ${added.map((value) => JSON.stringify(value)).join(', ')}` })
  }
  const baseProps = asSchema(base.properties)
  const headProps = asSchema(head.properties)
  const baseRequired = new Set((base.required ?? []) as string[])
  const headRequired = new Set((head.required ?? []) as string[])
  for (const name of Object.keys(baseProps)) {
    const path = `${where}/properties/${name}`
    if (!(name in headProps)) {
      if (direction === 'response') out.push({ breaking: true, rule: 'response-property-removed', where: path, message: `"${name}" is no longer returned` })
      else out.push({ breaking: false, rule: 'request-property-removed', where: path, message: `"${name}" is no longer read` })
      continue
    }
    if (direction === 'response' && baseRequired.has(name) && !headRequired.has(name)) out.push({ breaking: true, rule: 'response-property-optional', where: path, message: `"${name}" may now be missing` })
    if (direction === 'request' && !baseRequired.has(name) && headRequired.has(name)) out.push({ breaking: true, rule: 'request-property-required', where: path, message: `"${name}" is now required` })
    compareSchema(asSchema(baseProps[name]), asSchema(headProps[name]), baseDoc, headDoc, direction, path, out)
  }
  for (const name of Object.keys(headProps)) {
    if (name in baseProps) continue
    const path = `${where}/properties/${name}`
    if (direction === 'request' && headRequired.has(name)) out.push({ breaking: true, rule: 'request-property-added-required', where: path, message: `new required "${name}"` })
    else out.push({ breaking: false, rule: `${direction}-property-added`, where: path, message: `new optional "${name}"` })
  }
  if (base.items !== undefined && head.items !== undefined) compareSchema(asSchema(base.items), asSchema(head.items), baseDoc, headDoc, direction, `${where}/items`, out)
}

function successSchema(operation: OpenApiOperation, doc: OpenApiDocument): Schema | undefined {
  const success = Object.entries(operation.responses).find(([status]) => status.startsWith('2'))
  if (success === undefined) return undefined
  const entry =
    success[1].$ref !== undefined && success[1].$ref.startsWith('#/components/responses/')
      ? doc.components.responses?.[success[1].$ref.slice('#/components/responses/'.length)]
      : success[1]
  const media = entry?.content?.['application/json'] ?? (entry?.content ? Object.values(entry.content)[0] : undefined)
  const schema = media?.schema ?? media?.itemSchema
  return schema === undefined ? undefined : asSchema(schema)
}

function requestBodySchema(operation: OpenApiOperation): unknown {
  const content = operation.requestBody?.content
  if (content === undefined) return undefined
  return content['application/json']?.schema ?? Object.values(content)[0]?.schema
}

/**
 * Finds the changes from `base` to `head` and marks the ones that break existing clients.
 * The rules follow the oasdiff "breaking" set for the parts Factoria documents: removed operations,
 * response fields, enum values and types; new required request fields and parameters.
 */
export function diffOpenApi(base: OpenApiDocument, head: OpenApiDocument): readonly ApiChange[] {
  const out: ApiChange[] = []
  for (const [path, operations] of Object.entries(base.paths)) {
    for (const [method, operation] of Object.entries(operations) as [string, OpenApiOperation][]) {
      const where = `${method.toUpperCase()} ${path}`
      const next = head.paths[path]?.[method] as OpenApiOperation | undefined
      if (next === undefined) {
        out.push({ breaking: true, rule: 'operation-removed', where, message: 'the operation was removed' })
        continue
      }
      const baseParams = new Map((operation.parameters ?? []).map((parameter) => [`${parameter.in}:${parameter.name}`, parameter]))
      for (const parameter of next.parameters ?? []) {
        const before = baseParams.get(`${parameter.in}:${parameter.name}`)
        if (before === undefined && parameter.required) out.push({ breaking: true, rule: 'request-parameter-added-required', where, message: `new required ${parameter.in} parameter "${parameter.name}"` })
        else if (before !== undefined && !before.required && parameter.required) out.push({ breaking: true, rule: 'request-parameter-required', where, message: `${parameter.in} parameter "${parameter.name}" is now required` })
        else if (before !== undefined) compareSchema(asSchema(before.schema), asSchema(parameter.schema), base, head, 'request', `${where} ${parameter.in}:${parameter.name}`, out)
      }
      const baseBody = requestBodySchema(operation)
      const headBody = requestBodySchema(next)
      if (baseBody === undefined && headBody !== undefined && next.requestBody?.required === true) out.push({ breaking: true, rule: 'request-body-added-required', where, message: 'a request body is now required' })
      if (baseBody !== undefined && headBody !== undefined) compareSchema(asSchema(baseBody), asSchema(headBody), base, head, 'request', `${where} body`, out)
      const baseResponse = successSchema(operation, base)
      const headResponse = successSchema(next, head)
      if (baseResponse !== undefined && headResponse === undefined) out.push({ breaking: true, rule: 'response-body-removed', where, message: 'the response body schema was removed' })
      if (baseResponse !== undefined && headResponse !== undefined) compareSchema(baseResponse, headResponse, base, head, 'response', `${where} response`, out)
    }
  }
  for (const [path, operations] of Object.entries(head.paths)) {
    for (const method of Object.keys(operations)) if (base.paths[path]?.[method] === undefined) out.push({ breaking: false, rule: 'operation-added', where: `${method.toUpperCase()} ${path}`, message: 'new operation' })
  }
  return out
}

/** `1.4.2` → 1; anything that is not semver → NaN. */
export function majorOf(version: string): number {
  const match = /^v?(\d+)\.\d+\.\d+/.exec(version.trim())
  return match === null ? Number.NaN : Number(match[1])
}

/** Breaking changes are allowed only when the major version increased (or on 0.x, per SemVer §4). */
export function breakingAllowed(previous: string, next: string): boolean {
  const before = majorOf(previous)
  const after = majorOf(next)
  return Number.isFinite(before) && Number.isFinite(after) && (after > before || (before === 0 && after === 0 && previous !== next))
}
