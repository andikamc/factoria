import type { StandardSchemaV1 } from '@factoria-js/core'
import { isOptional, toJsonSchema } from '@factoria-js/validator'
import type { DataClass, DataShape } from './contracts.ts'
import { isDataClass } from './data.ts'

type Json = Readonly<Record<string, unknown>>

const SAFE_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function literal(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

/** A TypeScript type for a JSON Schema made by `toJsonSchema()`. Unknown shapes become `unknown`. */
function fromJson(json: Json): string {
  if (Array.isArray(json.anyOf)) return (json.anyOf as Json[]).map(fromJson).join(' | ')
  if (Array.isArray(json.enum)) return (json.enum as unknown[]).map(literal).join(' | ')
  if ('const' in json) return literal(json.const)
  const types = Array.isArray(json.type) ? (json.type as string[]) : typeof json.type === 'string' ? [json.type] : []
  if (types.length === 0) return 'unknown'
  return types
    .map((type) => {
      switch (type) {
        case 'string':
          return 'string'
        case 'number':
        case 'integer':
          return 'number'
        case 'boolean':
          return 'boolean'
        case 'null':
          return 'null'
        case 'array':
          return `${wrap(fromJson((json.items as Json | undefined) ?? {}))}[]`
        case 'object':
          return json.properties === undefined ? 'Record<string, unknown>' : objectType(json)
        default:
          return 'unknown'
      }
    })
    .join(' | ')
}

function wrap(type: string): string {
  return type.includes(' | ') ? `(${type})` : type
}

function key(name: string): string {
  return SAFE_KEY.test(name) ? name : JSON.stringify(name)
}

function objectType(json: Json): string {
  const required = new Set((json.required as string[] | undefined) ?? [])
  const members = Object.entries(json.properties as Record<string, Json>).map(([name, child]) => `${key(name)}${required.has(name) ? '' : '?'}: ${fromJson(child)}`)
  return `{ ${members.join('; ')} }`
}

/** The type of one field: a nested data class by its interface name, an array of one as `Name[]`, else from the schema. */
function fieldType(schema: StandardSchemaV1): string {
  if (isDataClass(schema)) return schema.name
  const item = (schema as { readonly kind?: string; readonly item?: StandardSchemaV1 }).item
  if ((schema as { readonly kind?: string }).kind === 'array' && isDataClass(item)) {
    const nullable = toJsonSchema(schema).type
    return Array.isArray(nullable) && nullable.includes('null') ? `${item.name}[] | null` : `${item.name}[]`
  }
  return fromJson(toJsonSchema(schema))
}

/**
 * TypeScript declarations for front-ends: `export interface User { … }` for `data` and, before it, every data class it
 * nests. Types describe the JSON `toJSON()` sends, so hidden fields are left out.
 *
 * Limits: `refine()` and `transform()` cannot be expressed, Temporal and Date fields are typed by their schema, and a
 * non-`@factoria-js/validator` schema becomes `unknown`.
 */
export function toTypeScript(...data: readonly DataClass<DataShape>[]): string {
  const done = new Set<string>()
  const blocks: string[] = []
  const visit = (current: DataClass<DataShape>): void => {
    if (done.has(current.name)) return
    done.add(current.name)
    for (const schema of Object.values(current.shape)) {
      if (isDataClass(schema)) visit(schema)
      const item = (schema as { readonly item?: StandardSchemaV1 }).item
      if (isDataClass(item)) visit(item)
    }
    const hidden = new Set(current.hidden)
    const lines = Object.entries(current.shape)
      .filter(([field]) => !hidden.has(field))
      .map(([field, schema]) => `  ${key(field)}${isDataClass(schema) || !isOptional(schema) ? '' : '?'}: ${fieldType(schema)}`)
    blocks.push(`export interface ${current.name} {\n${lines.join('\n')}\n}`)
  }
  for (const entry of data) visit(entry)
  return `${blocks.join('\n\n')}\n`
}
