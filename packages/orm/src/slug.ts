/**
 * Slug helpers for the `slug` model option. The uniqueness query runs in model.ts, where the database is known.
 */
import { FactoriaError } from '@factoria-js/core'
import type { ColumnMeta, ResolvedSlug, SlugOptions } from './contracts.ts'

/** Used when the source text has no letters or digits. */
export const SLUG_FALLBACK = 'untitled'

/**
 * Lowercase, diacritics removed (NFKD), every run of characters that are neither letters nor digits becomes one `-`.
 * Unicode letters are kept, so `Café Ñandú` → `cafe-nandu` and `日本語 ノート` → `日本語-ノート`.
 */
export function slugify(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
}

/** `base` cut to `max` characters with `suffix` appended; the cut never leaves a trailing `-`. */
export function fitSlug(base: string, suffix: string, max: number): string {
  const room = Math.max(1, max - suffix.length)
  return Array.from(base).slice(0, room).join('').replace(/-+$/, '') + suffix
}

/**
 * The slug a model writes: `from` (an attribute or a function of the attributes) slugified and cut to fit
 * `maxLength`. `taken(candidate)` says whether another row in the scope already holds it; the first free
 * candidate wins, `base`, `base-2`, `base-3`, … (the suffix counts against `maxLength`).
 */
export async function uniqueSlug(
  slug: ResolvedSlug,
  attributes: Readonly<Record<string, unknown>>,
  taken: (candidate: string) => Promise<boolean>,
): Promise<string> {
  const source = typeof slug.from === 'function' ? slug.from(attributes) : String(attributes[slug.from as string] ?? '')
  const base = fitSlug(slugify(source) || SLUG_FALLBACK, '', slug.maxLength)
  if (!slug.unique || !(await taken(base))) return base
  for (let n = 2; ; n++) {
    const candidate = fitSlug(base, `-${n}`, slug.maxLength)
    if (!(await taken(candidate))) return candidate
  }
}

/** Checks the `slug` option against the model's columns and resolves its defaults. */
export function resolveSlug(table: string, columns: Readonly<Record<string, ColumnMeta>>, options: SlugOptions): ResolvedSlug {
  const column = options.column ?? 'slug'
  const meta = columns[column]
  if (meta === undefined || meta.type !== 'string') throw new FactoriaError('FCT_E082', `${table}: the slug column "${column}" must be a col.string() attribute.`)
  if (typeof options.from === 'string' && columns[options.from] === undefined) throw new FactoriaError('FCT_E082', `${table}: the slug source "${options.from}" is not an attribute of the model.`)
  for (const attribute of options.scope ?? []) {
    if (columns[attribute] === undefined) throw new FactoriaError('FCT_E082', `${table}: the slug scope "${attribute}" is not an attribute of the model.`)
  }
  if (options.maxLength !== undefined && (!Number.isInteger(options.maxLength) || options.maxLength < 1)) throw new FactoriaError('FCT_E082', `${table}: slug maxLength must be a positive integer, got ${String(options.maxLength)}.`)
  return {
    from: options.from,
    column,
    unique: options.unique ?? true,
    onUpdate: options.onUpdate ?? false,
    maxLength: options.maxLength ?? meta.length ?? Number.POSITIVE_INFINITY,
    scope: options.scope ?? [],
  }
}
