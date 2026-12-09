import { FactoriaError } from '@factoria-js/core'
import type { ScrollProp } from './contracts.ts'

type Resolver = () => unknown
type MarkerKind = 'optional' | 'always' | 'defer' | 'merge' | 'deepMerge' | 'scroll'

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])

/** Where merged items go: the paths relative to the prop (`''` is the root) and the field that matches items. */
interface MergeRules {
  readonly append: readonly string[]
  readonly prepend: readonly string[]
  readonly matchOn: string | undefined
}

const NO_RULES: MergeRules = { append: [], prepend: [], matchOn: undefined }

/** A prop with special loading rules. Create it with {@link optional}, {@link always}, {@link defer}, {@link merge}, {@link deepMerge} or {@link scroll}. */
export class PropMarker {
  readonly kind: MarkerKind
  readonly resolve: Resolver
  readonly group: string
  readonly rules: MergeRules
  readonly pageName: string

  constructor(kind: MarkerKind, resolve: Resolver, group = 'default', rules: MergeRules = NO_RULES, pageName = 'page') {
    this.kind = kind
    this.resolve = resolve
    this.group = group
    this.rules = rules
    this.pageName = pageName
  }
}

/** Loaded only when a partial reload asks for it by name. */
export function optional(resolve: Resolver): PropMarker {
  return new PropMarker('optional', resolve)
}

/** Loaded on every visit, also when a partial reload did not list it. */
export function always(value: unknown): PropMarker {
  return new PropMarker('always', typeof value === 'function' ? (value as Resolver) : () => value)
}

/** Left out of the first render; the client fetches it right after (v2 deferred props), in `group`. */
export function defer(resolve: Resolver, group = 'default'): PropMarker {
  return new PropMarker('defer', resolve, group)
}

/** Options of {@link merge}. */
export interface MergeOptions {
  /** Nested path or paths to append to, such as `'data'`. Without `append` or `prepend`, the root is appended to. */
  readonly append?: string | readonly string[]
  /** Nested path or paths to prepend to. `true` prepends at the root. */
  readonly prepend?: true | string | readonly string[]
  /** Field that identifies an item (such as `'id'`): an incoming item with the same value replaces the existing one. */
  readonly matchOn?: string
}

/** Options of {@link deepMerge}. */
export interface DeepMergeOptions {
  /** Dotted path, relative to the prop, that identifies a nested item (such as `'messages.id'`). */
  readonly matchOn?: string
}

/** Options of {@link scroll}. */
export interface ScrollOptions {
  /** Query parameter that carries the page number. Default `'page'`. */
  readonly pageName?: string
}

/** Offset pagination, as `Page` of `@factoria-js/database` (`paginate()`) returns it. */
export interface OffsetPage {
  /** Items of this page. */
  readonly data: readonly unknown[]
  /** The current page number, from 1. */
  readonly page: number
  /** The last page number. */
  readonly lastPage: number
}

/** Cursor pagination, as `CursorPage` of `@factoria-js/database` returns it. */
export interface CursorPage {
  /** Items of this page. */
  readonly data: readonly unknown[]
  /** Cursor of the next page, or `null` on the last page. */
  readonly next: string | null
}

/** A paginated value that {@link scroll} accepts. */
export type ScrollablePage = OffsetPage | CursorPage

const resolverOf = (value: unknown): Resolver => (typeof value === 'function' ? (value as Resolver) : () => value)

/** Rejects a prop path that would reach a prototype. */
function checkPath(path: string): string {
  for (const segment of path.split('.')) {
    if (FORBIDDEN.has(segment)) throw new FactoriaError('FCT_E109', `inertia: "${path}" is not allowed as a prop path.`)
  }
  return path
}

/** The paths of one merge option; `true` is the root, written as `''`. */
function pathsOf(value: string | readonly string[] | true | undefined): string[] {
  if (value === undefined) return []
  if (value === true) return ['']
  const list: readonly string[] = typeof value === 'string' ? [value] : value
  return list.map(checkPath)
}

/**
 * Merges the value into the client's copy on partial reloads: `mergeProps` for `append`, `prependProps` for `prepend`,
 * `matchPropsOn` for `matchOn`. A full visit replaces the prop, as the protocol says. Without `append` or `prepend`,
 * the value is appended at the root.
 */
export function merge(value: unknown, options: MergeOptions = {}): PropMarker {
  const explicit = options.append !== undefined || options.prepend !== undefined
  return new PropMarker('merge', resolverOf(value), 'default', {
    append: explicit ? pathsOf(options.append) : [''],
    prepend: pathsOf(options.prepend),
    matchOn: options.matchOn === undefined ? undefined : checkPath(options.matchOn),
  })
}

/**
 * Deep-merges the value into the client's copy on partial reloads (`deepMergeProps`). With `matchOn`, nested items
 * are matched by that field and replaced instead of duplicated (`matchPropsOn`).
 */
export function deepMerge(value: unknown, options: DeepMergeOptions = {}): PropMarker {
  return new PropMarker('deepMerge', resolverOf(value), 'default', {
    append: [],
    prepend: [],
    matchOn: options.matchOn === undefined ? undefined : checkPath(options.matchOn),
  })
}

/**
 * Infinite scroll for a paginated value (offset or cursor), or a function returning one. Its `data` is appended on
 * partial reloads, and `scrollProps` tells the `<InfiniteScroll>` component which page comes next.
 */
export function scroll(paginator: ScrollablePage | (() => ScrollablePage | Promise<ScrollablePage>), options: ScrollOptions = {}): PropMarker {
  return new PropMarker('scroll', resolverOf(paginator), 'default', NO_RULES, options.pageName ?? 'page')
}

const SCROLL_MESSAGE = 'inertia.scroll(): the value must be an offset page (page, lastPage) or a cursor page (next).'

/** The `scrollProps` entry of one paginated value. */
function scrollMetaOf(value: unknown, pageName: string): ScrollProp {
  if (typeof value !== 'object' || value === null) throw new TypeError(SCROLL_MESSAGE)
  if ('page' in value && 'lastPage' in value) {
    const { page, lastPage } = value as OffsetPage
    return { pageName, previousPage: page > 1 ? page - 1 : null, nextPage: page < lastPage ? page + 1 : null, currentPage: page }
  }
  if ('next' in value) return { pageName, previousPage: null, nextPage: (value as CursorPage).next, currentPage: null }
  throw new TypeError(SCROLL_MESSAGE)
}

export interface PartialRequest {
  readonly only: readonly string[] | undefined
  readonly except: readonly string[]
}

const csv = (value: string | null): string[] => (value === null ? [] : value.split(',').map((item) => item.trim()).filter((item) => item !== ''))

/** The partial reload described by the request headers, or `undefined` for a full visit. */
export function partialOf(headers: Headers, component: string): PartialRequest | undefined {
  if (headers.get('x-inertia-partial-component') !== component) return undefined
  const only = csv(headers.get('x-inertia-partial-data'))
  const except = csv(headers.get('x-inertia-partial-except'))
  if (only.length === 0 && except.length === 0) return undefined
  return { only: only.length === 0 ? undefined : only, except }
}

interface MergingLists {
  mergeProps: string[]
  prependProps: string[]
  deepMergeProps: string[]
  matchPropsOn: string[]
}

/** What `resolveProps` returns: the props to send and the page object fields the props need. */
export interface ResolvedProps extends MergingLists {
  readonly props: Record<string, unknown>
  readonly deferred: Record<string, string[]>
  readonly scrollProps: Record<string, ScrollProp>
}

/** Adds the merge entries of one included prop to the page object lists. */
function registerMerging(lists: MergingLists, key: string, marker: PropMarker): void {
  if (marker.kind === 'scroll') {
    lists.mergeProps.push(`${key}.data`)
    return
  }
  const at = (paths: readonly string[]): string[] => paths.map((path) => (path === '' ? key : `${key}.${path}`))
  const { matchOn } = marker.rules
  if (marker.kind === 'deepMerge') {
    lists.deepMergeProps.push(key)
    if (matchOn !== undefined) lists.matchPropsOn.push(`${key}.${matchOn}`)
    return
  }
  const appended = at(marker.rules.append)
  const prepended = at(marker.rules.prepend)
  lists.mergeProps.push(...appended)
  lists.prependProps.push(...prepended)
  if (matchOn !== undefined) for (const path of [...appended, ...prepended]) lists.matchPropsOn.push(`${path}.${matchOn}`)
}

/**
 * Resolves props for one page. Plain values are kept, functions are called (lazy props, awaited),
 * `optional` props need a partial reload that names them, `defer` props are listed in `deferredProps`.
 * Merge entries are listed only on partial reloads, scroll metadata whenever the scroll prop is sent.
 */
export async function resolveProps(props: Readonly<Record<string, unknown>>, partial: PartialRequest | undefined): Promise<ResolvedProps> {
  const out = Object.create(null) as Record<string, unknown>
  const deferred: Record<string, string[]> = {}
  const merging: MergingLists = { mergeProps: [], prependProps: [], deepMergeProps: [], matchPropsOn: [] }
  const scrollProps: Record<string, ScrollProp> = {}
  for (const [key, raw] of Object.entries(props)) {
    if (FORBIDDEN.has(key)) throw new FactoriaError('FCT_E109', `inertia: "${key}" is not allowed as a prop name.`)
    const marker = raw instanceof PropMarker ? raw : undefined
    const requested = partial === undefined ? undefined : (partial.only === undefined || partial.only.includes(key)) && !partial.except.includes(key)
    if (marker?.kind === 'always') {
      out[key] = await marker.resolve()
      continue
    }
    if (marker?.kind === 'optional') {
      if (requested === true && partial?.only?.includes(key) === true) out[key] = await marker.resolve()
      continue
    }
    if (marker?.kind === 'defer') {
      if (requested === true && partial?.only?.includes(key) === true) out[key] = await marker.resolve()
      else if (partial === undefined) (deferred[marker.group] ??= []).push(key)
      continue
    }
    if (marker?.kind === 'merge' || marker?.kind === 'deepMerge' || marker?.kind === 'scroll') {
      if (partial !== undefined && requested !== true) continue
      out[key] = await marker.resolve()
      if (marker.kind === 'scroll') scrollProps[key] = scrollMetaOf(out[key], marker.pageName)
      if (partial !== undefined) registerMerging(merging, key, marker)
      continue
    }
    if (partial !== undefined && requested !== true) continue
    out[key] = typeof raw === 'function' ? await (raw as Resolver)() : raw
  }
  return { props: out, deferred, ...merging, scrollProps }
}
