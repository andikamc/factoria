import { FactoriaError } from '@factoria-js/core'
import type { StandardSchemaV1, ValidationIssue } from '@factoria-js/core'
import type { ValidatorAdapter } from './contracts.ts'

export type InputPart = 'params' | 'query' | 'body'

export type PartResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

function isStandardSchema(schema: unknown): schema is StandardSchemaV1 {
  return (typeof schema === 'object' || typeof schema === 'function') && schema !== null && '~standard' in schema
}

/**
 * Turns a route schema into a Standard Schema. Standard Schemas pass through; others go through the
 * first `extend.validator` adapter that accepts them. Anything else is a boot error.
 */
export function toStandardSchema(schema: unknown, adapters: readonly ValidatorAdapter[], where: string): StandardSchemaV1 {
  if (isStandardSchema(schema)) return schema
  const adapter = adapters.find((candidate) => candidate.accepts(schema))
  if (adapter !== undefined) return adapter.toStandard(schema)
  throw new FactoriaError('FCT_E049', `The ${where} schema is not a Standard Schema and no extend.validator adapter accepts it.`, { meta: { where } })
}

function escapePointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1')
}

/** RFC 6901 pointer in fragment form: `#/body/items/0/name`. */
export function toPointer(part: InputPart, path: StandardSchemaV1.Issue['path']): string {
  const segments = (path ?? []).map((segment) => escapePointerSegment(String(typeof segment === 'object' ? segment.key : segment)))
  return ['#', part, ...segments].join('/')
}

/** Runs the schema (sync or async) on one input part. */
export async function validatePart(schema: StandardSchemaV1, value: unknown, part: InputPart): Promise<PartResult> {
  const result = await schema['~standard'].validate(value)
  if (result.issues !== undefined) {
    return { ok: false, issues: result.issues.map((issue) => ({ pointer: toPointer(part, issue.path), detail: issue.message })) }
  }
  return { ok: true, value: result.value }
}

/**
 * Validates one input value against a Standard Schema and returns the parsed output. On failure it
 * throws the FCT_E042 problem the kernel raises for a route schema, with pointers under `#/<part>/...`.
 * Use it where a route `body` schema cannot reach, e.g. multipart text fields.
 */
export async function validateInput<T = unknown>(schema: StandardSchemaV1<unknown, T>, value: unknown, part: InputPart): Promise<T> {
  const result = await validatePart(schema, value, part)
  if (!result.ok) throw new FactoriaError('FCT_E042', 'The request failed validation.', { issues: result.issues })
  return result.value as T
}

/** Runs the response schema; the returned value is the schema output (extra fields stripped). */
export async function validateResponse(schema: StandardSchemaV1, value: unknown): Promise<{ readonly value: unknown } | { readonly issues: readonly ValidationIssue[] }> {
  const result = await schema['~standard'].validate(value)
  if (result.issues !== undefined) {
    return { issues: result.issues.map((issue) => ({ pointer: toPointer('body', issue.path).replace('#/body', '#'), detail: issue.message })) }
  }
  return { value: result.value }
}
