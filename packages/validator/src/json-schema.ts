import type { StandardSchemaV1 } from '@factoria-js/core'
import type { ToJsonSchemaOptions } from './contracts.ts'
import type { SchemaConfig } from './schema.ts'

type JsonSchema = Record<string, unknown>

interface Inspectable {
  readonly kind: string
  readonly '~config': SchemaConfig
  readonly shape?: Readonly<Record<string, StandardSchemaV1>>
  readonly item?: StandardSchemaV1
  readonly members?: readonly StandardSchemaV1[]
  readonly keySchema?: StandardSchemaV1
  readonly valueSchema?: StandardSchemaV1
  readonly inner?: StandardSchemaV1
  readonly hasDefault?: boolean
}

function isInspectable(schema: StandardSchemaV1): schema is StandardSchemaV1 & Inspectable {
  return typeof (schema as { kind?: unknown }).kind === 'string' && typeof (schema as { '~config'?: unknown })['~config'] === 'object'
}

/** True when the schema accepts `undefined` (optional or defaulted): the property is not required. */
export function isOptional(schema: StandardSchemaV1): boolean {
  if (!isInspectable(schema)) return false
  const config = schema['~config']
  if (config.optional || config.getDefault !== undefined) return true
  if (schema.kind === 'preprocess' && schema.inner !== undefined) return isOptional(schema.inner)
  if (schema.kind === 'dateRange' && schema.hasDefault === true) return true
  return false
}

/**
 * JSON Schema (draft 2020-12, as used by OpenAPI 3.1) for a `@factoria-js/validator` schema, describing
 * its INPUT. Custom `refine()` checks and `transform()`s cannot be expressed and are left out;
 * schemas registered in `options.definitions` emit `$ref` instead of inlining; unknown Standard Schema
 * vendors become `{}` (any value).
 */
export function toJsonSchema(schema: StandardSchemaV1, options?: ToJsonSchemaOptions): JsonSchema {
  if (!isInspectable(schema)) return {}
  const config = schema['~config']
  if (options?.definitions !== undefined && options.inlineRoot !== true) {
    const refName =
      options.definitions.get(schema) ??
      (config.optionalOf === undefined ? undefined : options.definitions.get(config.optionalOf))
    if (refName !== undefined) {
      return { $ref: refName.startsWith('#') ? refName : `${options.refPrefix ?? '#/components/schemas/'}${refName}` }
    }
  }
  const childOptions: ToJsonSchemaOptions | undefined =
    options === undefined ? undefined : { ...options, inlineRoot: false }
  let out: JsonSchema
  switch (schema.kind) {
    case 'string':
      out = { type: 'string' }
      break
    case 'number':
      out = { type: 'number' }
      break
    case 'boolean':
      out = { type: 'boolean' }
      break
    case 'literal':
    case 'enum':
    case 'unknown':
      out = {}
      break
    case 'array':
      out = { type: 'array', items: schema.item === undefined ? {} : toJsonSchema(schema.item, childOptions) }
      break
    case 'object': {
      const shape = schema.shape ?? {}
      const required = Object.entries(shape).filter(([, child]) => !isOptional(child)).map(([key]) => key)
      out = {
        type: 'object',
        properties: Object.fromEntries(Object.entries(shape).map(([key, child]) => [key, toJsonSchema(child, childOptions)])),
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: config.unknownKeys === 'passthrough',
      }
      break
    }
    case 'record':
      out = {
        type: 'object',
        ...(schema.keySchema === undefined ? {} : { propertyNames: toJsonSchema(schema.keySchema, childOptions) }),
        additionalProperties: schema.valueSchema === undefined ? true : toJsonSchema(schema.valueSchema, childOptions),
      }
      break
    case 'union':
      out = { anyOf: (schema.members ?? []).map((member) => toJsonSchema(member, childOptions)) }
      break
    case 'preprocess':
      out = schema.inner === undefined ? {} : { ...toJsonSchema(schema.inner, childOptions) }
      break
    default:
      out = {}
  }
  Object.assign(out, config.jsonSchema)
  const defaulted = config.getDefault?.()
  if (defaulted !== undefined) out.default = defaulted
  if (config.nullable) {
    if ('type' in out && typeof out.type === 'string') {
      out = { ...out, type: [out.type, 'null'] }
    } else {
      const { description, ...inner } = out
      out = description === undefined ? { anyOf: [inner, { type: 'null' }] } : { anyOf: [inner, { type: 'null' }], description }
    }
  }
  return out
}
