import { FactoriaError } from '@factoria-js/core'
import type { Subject } from './contracts.ts'

const TYPE = /^[A-Za-z][A-Za-z0-9_.:-]*$/
const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const MAX_INPUTS = 1000

/** FCT_E042 for one bad argument; the message is safe to show. */
export function invalid(field: string, detail: string): FactoriaError {
  return new FactoriaError('FCT_E042', `${field}: ${detail}`, { expose: true, issues: [{ pointer: `#/${field}`, detail }] })
}

/** A tag type or subject type: a letter, then letters, digits and `_ . : -`. At most 64 characters. */
export function typeName(value: unknown, field = 'type'): string {
  if (typeof value !== 'string' || value === '') throw invalid(field, 'must be a non-empty string.')
  if (value.length > 64) throw invalid(field, 'must be at most 64 characters.')
  if (!TYPE.test(value)) throw invalid(field, 'must start with a letter and contain only letters, digits and _ . : -.')
  return value
}

/** A tag name: a string of 1 to 100 characters once trimmed. */
export function tagName(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') throw invalid(field, 'must be a string.')
  const trimmed = value.trim()
  if (trimmed === '') throw invalid(field, 'must not be empty.')
  if (trimmed.length > 100) throw invalid(field, 'must be at most 100 characters.')
  return trimmed
}

/** A locale such as `en`, `id` or `pt-BR`. */
export function localeName(value: unknown, field = 'locale'): string {
  if (typeof value !== 'string' || !LOCALE.test(value) || value.length > 35) throw invalid(field, 'must be a locale such as "en", "id" or "pt-BR".')
  return value
}

/** Names per locale, each locale and name checked. */
export function nameMap(value: unknown, field = 'names'): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(field, 'must be an object of locale to name.')
  const result: Record<string, string> = {}
  for (const [locale, name] of Object.entries(value)) result[localeName(locale, `${field}.${locale}`)] = tagName(name, `${field}.${locale}`)
  return result
}

/** The stored form of a subject: both parts validated, the id as text. */
export function subjectKey(subject: Subject): { readonly taggable_type: string; readonly taggable_id: string } {
  const id: unknown = (subject as { readonly id?: unknown } | null | undefined)?.id
  const type = typeName((subject as { readonly type?: unknown } | null | undefined)?.type, 'subject.type')
  if (typeof id === 'number' ? !Number.isFinite(id) : typeof id !== 'string' || id === '') throw invalid('subject.id', 'must be a non-empty string or a finite number.')
  const asText = String(id)
  if (asText.length > 191) throw invalid('subject.id', 'must be at most 191 characters.')
  return { taggable_type: type, taggable_id: asText }
}

/** A limit from 1 to 1000. */
export function limitOf(value: unknown, field = 'limit'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1000) throw invalid(field, 'must be an integer from 1 to 1000.')
  return value
}

/** A list from a value or a list, at most 1000 long. */
export function listOf(value: unknown, field: string): readonly unknown[] {
  const list: readonly unknown[] = Array.isArray(value) ? (value as readonly unknown[]) : [value]
  if (list.length > MAX_INPUTS) throw invalid(field, `takes at most ${MAX_INPUTS} entries.`)
  return list
}

/**
 * The slug of a name: lowercase, accents removed (NFKD), every run of characters that are not letters or digits
 * becomes one `-`, dashes trimmed from both ends. `Crème Brûlée!` is `creme-brulee`.
 */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    // Only the combining diacritics of Latin, Greek and Cyrillic go; other marks (kana voicing, Indic vowel signs)
    // change the meaning of a word, so they stay.
    .replaceAll(/[\u0300-\u036f]+/g, '')
    .replaceAll(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replaceAll(/^-+|-+$/g, '')
    .normalize('NFC')
}

/** The slug of a validated name; a name with no letter or digit, or a slug over 191 characters, is FCT_E042. */
export function slugOf(name: string, field = 'name'): string {
  const slug = slugify(name)
  if (slug === '') throw invalid(field, 'must contain at least one letter or digit.')
  if (slug.length > 191) throw invalid(field, 'makes a slug longer than 191 characters.')
  return slug
}
