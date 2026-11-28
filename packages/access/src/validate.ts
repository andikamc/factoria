import { FactoriaError } from '@factoria-js/core'
import type { AccessOptions, Names, Subject } from './contracts.ts'

const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:/-]*$/
const GUARD = /^[A-Za-z][A-Za-z0-9_-]*$/
const TYPE = /^[A-Za-z][A-Za-z0-9_.:-]*$/

/** FCT_E042 for one bad argument; the message is safe to show. */
function invalid(field: string, detail: string): FactoriaError {
  return new FactoriaError('FCT_E042', `${field}: ${detail}`, { expose: true, issues: [{ pointer: `#/${field}`, detail }] })
}

function text(value: unknown, field: string, pattern: RegExp, max: number, shape: string): string {
  if (typeof value !== 'string' || value === '') throw invalid(field, 'must be a non-empty string.')
  if (value.length > max) throw invalid(field, `must be at most ${max} characters.`)
  if (!pattern.test(value)) throw invalid(field, shape)
  return value
}

/** A role name: letters, digits and `_ . : / -`, starting with a letter, digit or `_`. At most 120 characters. */
export function roleName(value: unknown, field = 'role'): string {
  return text(value, field, NAME, 120, 'may only contain letters, digits and _ . : / - (and must not start with a symbol).')
}

/** A permission name: like a role name, or the single `*` that means everything. */
export function permissionName(value: unknown, field = 'permission'): string {
  return value === '*' ? '*' : text(value, field, NAME, 120, 'may only contain letters, digits and _ . : / - (or be exactly "*").')
}

/** A guard name: a letter, then letters, digits, `_` or `-`. At most 64 characters. */
export function guardName(value: unknown, field = 'guard'): string {
  return text(value, field, GUARD, 64, 'must start with a letter and contain only letters, digits, _ and -.')
}

/** A scope name (e.g. `org:1`): letters, digits and `_ . : / -`, starting with a letter, digit or `_`. At most 191 characters. */
export function scopeName(value: unknown, field = 'scope'): string {
  return text(value, field, NAME, 191, 'may only contain letters, digits and _ . : / - (and must not start with a symbol).')
}

/** A subject type: a letter, then letters, digits and `_ . : -`. At most 64 characters. */
export function subjectType(value: unknown, field = 'type'): string {
  return text(value, field, TYPE, 64, 'must start with a letter and contain only letters, digits and _ . : -.')
}

/** The stored form of a subject: both parts validated, the id as text. */
export function subjectKey(subject: Subject): { readonly subject_type: string; readonly subject_id: string } {
  const id: unknown = (subject as { readonly id?: unknown } | null | undefined)?.id
  const type = subjectType((subject as { readonly type?: unknown } | null | undefined)?.type, 'subject.type')
  if (typeof id === 'number' ? !Number.isFinite(id) : typeof id !== 'string' || id === '') throw invalid('subject.id', 'must be a non-empty string or a finite number.')
  const asText = String(id)
  if (asText.length > 191) throw invalid('subject.id', 'must be at most 191 characters.')
  return { subject_type: type, subject_id: asText }
}

/** One or several names, each checked, without duplicates, in the given order. An empty list is refused. */
export function nameList(input: Names, check: (value: unknown, field?: string) => string, field: string): readonly string[] {
  const values = typeof input === 'string' ? [input] : input
  if (!Array.isArray(values) || values.length === 0) throw invalid(field, 'needs at least one name.')
  return [...new Set((values as readonly unknown[]).map((value) => check(value, field)))]
}

/** Checks plugin options and fills the defaults; a bad value is FCT_E024. */
export function validateOptions(options: AccessOptions | undefined): Required<AccessOptions> {
  try {
    return { guard: guardName(options?.guard ?? 'web', 'guard'), subjectType: subjectType(options?.subjectType ?? 'user', 'subjectType') }
  } catch (error) {
    throw new FactoriaError('FCT_E024', `access: invalid option, ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}
