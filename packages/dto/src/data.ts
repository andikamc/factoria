import { FactoriaError } from '@factoria-js/core'
import type { StandardSchemaV1, ValidationIssue } from '@factoria-js/core'
import type { DataClass, DataOptions, DataResult, DataShape, DataValue, NameMapping } from './contracts.ts'

type Issue = StandardSchemaV1.Issue
type Fields = Record<string, unknown>

const NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const RESERVED = new Set(['__proto__', 'constructor', 'prototype'])
const dataClasses = new WeakSet<object>()

/** True when `schema` was made by {@link defineData}. */
export function isDataClass(schema: unknown): schema is DataClass<DataShape> {
  return typeof schema === 'object' && schema !== null && dataClasses.has(schema)
}

function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

/** The input keys tried for `field`, first match wins. */
function inputKeys(field: string, mapping: NameMapping | undefined): readonly string[] {
  if (mapping === undefined) return [field]
  if (mapping === 'snake_case') {
    const snake = snakeCase(field)
    return snake === field ? [field] : [snake, field]
  }
  return [mapping[field] ?? field]
}

function escapeSegment(segment: PropertyKey): string {
  return String(segment).replaceAll('~', '~0').replaceAll('/', '~1')
}

function pointerOf(path: Issue['path']): string {
  const segments = (path ?? []).map((segment) => escapeSegment(typeof segment === 'object' ? segment.key : segment))
  return ['#', ...segments].join('/')
}

function readField(input: object, keys: readonly string[]): { readonly value: unknown } | { readonly error: unknown } {
  try {
    // Plain property reads of the declared keys only: never spread, enumerate or call toJSON() on the input, so an
    // ORM model's unloaded relations (accessors that throw) are touched only when the shape names them.
    for (const key of keys) {
      const value = (input as Fields)[key]
      if (value !== undefined) return { value }
    }
    return { value: undefined }
  } catch (error) {
    return { error }
  }
}

function runSchema(schema: StandardSchemaV1, value: unknown): StandardSchemaV1.Result<unknown> {
  const result = schema['~standard'].validate(value)
  if (result instanceof Promise) {
    throw new TypeError('@factoria-js/dto: a field schema validated asynchronously; data classes need synchronous schemas.')
  }
  return result
}

function validate<S extends DataShape>(shape: S, mapping: NameMapping | undefined, input: unknown): StandardSchemaV1.Result<DataValue<S>> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { issues: [{ message: 'Expected an object', path: [] }] }
  }
  const issues: Issue[] = []
  const out: Fields = Object.create(null) as Fields
  for (const [field, schema] of Object.entries(shape)) {
    const keys = inputKeys(field, mapping)
    const read = readField(input, keys)
    if ('error' in read) {
      const reason = read.error instanceof Error ? read.error.message : String(read.error)
      issues.push({ message: `Could not read ${field}: ${reason}`, path: [field] })
      continue
    }
    const result = runSchema(schema, read.value)
    if (result.issues !== undefined) {
      for (const issue of result.issues) issues.push({ message: issue.message, path: [field, ...(issue.path ?? [])] })
    } else if (result.value !== undefined) {
      out[field] = result.value
    }
  }
  if (issues.length > 0) return { issues }
  return { value: Object.freeze(Object.assign({}, out)) as DataValue<S> }
}

function toIssues(issues: readonly Issue[]): ValidationIssue[] {
  return issues.map((issue) => ({ pointer: pointerOf(issue.path), detail: issue.message }))
}

function failure(name: string, issues: readonly Issue[]): FactoriaError {
  return new FactoriaError('FCT_E042', `${name}: the input is not valid.`, { issues: toIssues(issues), expose: true })
}

/** JSON-safe form of one value: nested data classes use their own `toJSON`, dates and Temporal become strings. */
function serialize(schema: StandardSchemaV1 | undefined, value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (isDataClass(schema)) return schema.toJSON(value as never)
  const item = (schema as { readonly item?: StandardSchemaV1 } | undefined)?.item
  if (Array.isArray(value)) return value.map((entry) => serialize(item, entry))
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') return (value as { toJSON(): unknown }).toJSON()
  if (typeof value === 'bigint') return value.toString()
  return value
}

function checkShape(name: string, shape: DataShape, options: DataOptions<DataShape>): void {
  if (!NAME.test(name)) throw new TypeError(`defineData: name "${name}" must be a valid identifier`)
  for (const [field, schema] of Object.entries(shape)) {
    if (RESERVED.has(field)) throw new TypeError(`defineData(${name}): field "${field}" is reserved`)
    if (typeof schema !== 'object' || schema === null || !('~standard' in schema)) {
      throw new TypeError(`defineData(${name}): field "${field}" is not a Standard Schema`)
    }
  }
  for (const field of options.hidden ?? []) {
    if (!Object.hasOwn(shape, field)) throw new TypeError(`defineData(${name}): hidden field "${field}" is not declared`)
  }
  const mapping = options.mapInput
  if (mapping !== undefined && mapping !== 'snake_case') {
    for (const field of Object.keys(mapping)) {
      if (!Object.hasOwn(shape, field)) throw new TypeError(`defineData(${name}): mapInput names "${field}", which is not declared`)
    }
  }
}

function makePartial(schema: StandardSchemaV1): StandardSchemaV1 {
  return {
    '~standard': {
      version: 1,
      vendor: 'factoria-dto',
      validate: (value) => (value === undefined ? { value: undefined } : schema['~standard'].validate(value)),
    },
  }
}

/**
 * Defines a data class: a named set of fields, each a Standard Schema.
 *
 * ```ts
 * const UserData = defineData('User', { email: schema.string().email(), fullName: schema.string() }, { mapInput: 'snake_case' })
 * type User = DataOf<typeof UserData>
 * router.post('/users', { body: UserData }, ({ body }) => UserData.toJSON(body))
 * ```
 *
 * Invalid names, non-schema fields, or `hidden` / `mapInput` naming an undeclared field throw a TypeError here.
 */
export function defineData<const S extends DataShape>(name: string, shape: S, options: DataOptions<S> = {}): DataClass<S> {
  checkShape(name, shape, options as DataOptions<DataShape>)
  const hidden = Object.freeze([...(options.hidden ?? [])]) as readonly string[]
  const hiddenSet = new Set(hidden)
  const mapping = options.mapInput

  const data: DataClass<S> = {
    name,
    shape,
    hidden,
    '~standard': {
      version: 1,
      vendor: 'factoria-dto',
      validate: (value) => validate(shape, mapping, value),
    },
    from(input) {
      const result = validate(shape, mapping, input)
      if (result.issues !== undefined) throw failure(name, result.issues)
      return result.value
    },
    safeFrom(input): DataResult<DataValue<S>> {
      const result = validate(shape, mapping, input)
      return result.issues === undefined ? { ok: true, value: result.value } : { ok: false, issues: toIssues(result.issues) }
    },
    collection(inputs) {
      if (!Array.isArray(inputs)) throw failure(name, [{ message: 'Expected an array', path: [] }])
      const issues: Issue[] = []
      const values = inputs.map((input: unknown, index) => {
        const result = validate(shape, mapping, input)
        if (result.issues !== undefined) for (const issue of result.issues) issues.push({ message: issue.message, path: [index, ...(issue.path ?? [])] })
        return result.issues === undefined ? result.value : undefined
      })
      if (issues.length > 0) throw failure(name, issues)
      return Object.freeze(values as DataValue<S>[])
    },
    toJSON(value) {
      const out: Fields = {}
      for (const [field, schema] of Object.entries(shape)) {
        if (hiddenSet.has(field)) continue
        const entry = (value as Fields)[field]
        if (entry !== undefined) out[field] = serialize(schema, entry)
      }
      return out
    },
    partial(partialName = `Partial${name}`) {
      const loose = Object.fromEntries(Object.entries(shape).map(([field, schema]) => [field, makePartial(schema)]))
      return defineData(partialName, loose, { hidden: hidden as never, ...(mapping === undefined ? {} : { mapInput: mapping }) }) as never
    },
  }
  dataClasses.add(data)
  return Object.freeze(data)
}
