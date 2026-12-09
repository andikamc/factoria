import { FactoriaError } from '@factoria-js/core'

/** One compiled path segment. Matching never uses a regular expression. */
export type Segment =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'param'; readonly name: string; readonly optional: boolean }
  | { readonly kind: 'wildcard'; readonly name: string }

export interface CompiledPattern {
  /** Normalized pattern: leading `/`, no trailing `/` (except the root). */
  readonly pattern: string
  readonly segments: readonly Segment[]
  /** Param names in pattern order; optional params end in `?`; a bare `*` is `wildcard`. */
  readonly params: readonly string[]
  /** Pattern with param names removed (`/users/:`), used to detect duplicate routes. */
  readonly shape: string
}

/** Characters that mean "regex" or glob syntax to other routers; never allowed in a literal segment. */
const FORBIDDEN_LITERAL_CHARS = '()[]{}+?\\^$|*'
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function isNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

function isNameChar(code: number): boolean {
  return isNameStart(code) || (code >= 48 && code <= 57)
}

/** `[A-Za-z_][A-Za-z0-9_]*`, checked character by character. */
function isValidName(name: string): boolean {
  if (name.length === 0 || !isNameStart(name.charCodeAt(0))) return false
  for (let index = 1; index < name.length; index++) {
    if (!isNameChar(name.charCodeAt(index))) return false
  }
  return !RESERVED_NAMES.has(name)
}

/**
 * Compiles a route pattern. Segments are literals, `:name`, `:name?` (trailing only) or a final
 * `*` / `*name`. Anything that looks like regex is rejected with FCT_E045.
 */
export function compilePattern(input: string): CompiledPattern {
  const fail = (reason: string): FactoriaError =>
    new FactoriaError('FCT_E045', `Invalid route pattern "${input}": ${reason}.`, { meta: { pattern: input } })

  if (!input.startsWith('/')) throw fail('it must start with "/"')
  const trimmed = input.length > 1 && input.endsWith('/') ? input.slice(0, -1) : input
  const parts = trimmed === '/' ? [] : trimmed.slice(1).split('/')

  const segments: Segment[] = []
  const names = new Set<string>()
  const params: string[] = []
  let sawOptional = false

  parts.forEach((part, index) => {
    const isLast = index === parts.length - 1
    if (part === '') throw fail('it contains an empty segment')

    if (part.startsWith(':')) {
      const optional = part.endsWith('?')
      const name = part.slice(1, optional ? -1 : undefined)
      if (!isValidName(name)) throw fail(`"${part}" is not a valid parameter name (letters, digits and "_", not starting with a digit)`)
      if (names.has(name)) throw fail(`the parameter "${name}" is used twice`)
      if (sawOptional && !optional) throw fail('a required parameter cannot follow an optional one')
      names.add(name)
      sawOptional ||= optional
      params.push(optional ? `${name}?` : name)
      segments.push({ kind: 'param', name, optional })
      return
    }

    if (part.startsWith('*')) {
      const rawName = part.slice(1)
      const name = rawName === '' ? 'wildcard' : rawName
      if (rawName !== '' && !isValidName(rawName)) throw fail(`"${part}" is not a valid wildcard name`)
      if (!isLast) throw fail('a wildcard is only allowed as the last segment')
      if (sawOptional) throw fail('a wildcard cannot follow an optional parameter')
      if (names.has(name)) throw fail(`the parameter "${name}" is used twice`)
      names.add(name)
      params.push(name)
      segments.push({ kind: 'wildcard', name })
      return
    }

    for (const char of part) {
      if (FORBIDDEN_LITERAL_CHARS.includes(char)) {
        throw fail(`the character "${char}" is not allowed in a literal segment; patterns accept no regex, validate formats with a params schema instead`)
      }
    }
    segments.push({ kind: 'literal', value: part })
  })

  const pattern = segments.length === 0 ? '/' : `/${parts.join('/')}`
  const shape =
    segments.length === 0
      ? '/'
      : `/${segments.map((segment) => (segment.kind === 'literal' ? segment.value : segment.kind === 'param' ? (segment.optional ? ':?' : ':') : '*')).join('/')}`
  return { pattern, segments, params, shape }
}

/** Joins pattern pieces (`/orgs/:org`, `/users`, `/:id`) into one pattern; empty pieces are skipped. */
export function joinPatterns(...pieces: readonly string[]): string {
  const parts: string[] = []
  for (const piece of pieces) {
    for (const part of piece.split('/')) {
      if (part !== '') parts.push(part)
    }
  }
  return `/${parts.join('/')}`
}

/**
 * Splits a URL pathname into percent-decoded segments. A trailing slash is ignored
 * (`/users/` matches `/users`). Malformed percent-encoding is FCT_E047.
 */
export function splitPath(pathname: string): string[] {
  const raw = pathname.split('/').slice(1)
  if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop()
  try {
    return raw.map((segment) => decodeURIComponent(segment))
  } catch (error) {
    throw new FactoriaError('FCT_E047', 'The request path contains malformed percent-encoding.', { cause: error })
  }
}

function unsafePath(): FactoriaError {
  return new FactoriaError('FCT_E047', 'The request path contains an unsafe parameter value.')
}

/** A `:param` value must stay one plain segment: no `/`, `\` or NUL once decoded (path confusion). */
function assertSafeParam(value: string): void {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code === 0x2f || code === 0x5c || code === 0) throw unsafePath()
  }
}

/** A `*` value may span segments, but never carries NUL or a `.` / `..` segment. */
function assertSafeWildcard(value: string): void {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) === 0) throw unsafePath()
  }
  for (const part of value.split('/')) {
    if (part === '.' || part === '..') throw unsafePath()
  }
}

/**
 * Matches decoded path segments against a compiled pattern; returns prototype-less params or `undefined`.
 * Throws FCT_E047 when a matched parameter decodes to something that is not a safe path value.
 */
export function matchPattern(compiled: CompiledPattern, path: readonly string[]): Record<string, string> | undefined {
  const params: Record<string, string> = Object.create(null)
  let index = 0
  for (const segment of compiled.segments) {
    const value = path[index]
    if (segment.kind === 'literal') {
      if (value !== segment.value) return undefined
      index++
    } else if (segment.kind === 'param') {
      if (value === undefined) {
        if (segment.optional) continue
        return undefined
      }
      if (value === '') return undefined
      params[segment.name] = value
      index++
    } else {
      if (value === undefined) return undefined
      params[segment.name] = path.slice(index).join('/')
      index = path.length
    }
  }
  if (index < path.length) return undefined
  // Checked only for a complete match, so a route that does not apply never rejects the request.
  for (const segment of compiled.segments) {
    if (segment.kind === 'literal') continue
    const value = params[segment.name]
    if (value === undefined) continue
    if (segment.kind === 'param') assertSafeParam(value)
    else assertSafeWildcard(value)
  }
  return params
}

function rank(segment: Segment | undefined): number {
  if (segment === undefined) return 3.5
  if (segment.kind === 'literal') return 4
  if (segment.kind === 'param') return segment.optional ? 2 : 3
  return 1
}

/** Negative when `a` is more specific than `b`: static > param > optional param > wildcard. */
export function compareSpecificity(a: CompiledPattern, b: CompiledPattern): number {
  const length = Math.min(a.segments.length, b.segments.length)
  for (let index = 0; index < length; index++) {
    const difference = rank(b.segments[index]) - rank(a.segments[index])
    if (difference !== 0) return difference
  }
  // Same prefix: the shorter pattern is the more static one (`/a` beats `/a/:x?`).
  return a.segments.length - b.segments.length
}

export type MatchResult<T> =
  | { readonly type: 'match'; readonly route: T; readonly params: Record<string, string> }
  | { readonly type: 'method-not-allowed'; readonly allow: readonly string[] }
  | { readonly type: 'not-found' }

/** A matcher built once at boot; `match` answers exactly what `matchRoute` answers for the same table. */
export interface RouteMatcher<T> {
  match(method: string, path: readonly string[]): MatchResult<T>
}

interface TrieNode<T> {
  /** Routes whose pattern ends here, in table order (most specific first). */
  readonly terminals: T[]
  readonly literal: Map<string, TrieNode<T>>
  param: TrieNode<T> | undefined
  /** Optional param that may be skipped: the same node reached without consuming a segment. */
  optional: TrieNode<T> | undefined
  /** Wildcard routes that end at this node, in table order. */
  readonly wildcards: T[]
}

const newNode = <T>(): TrieNode<T> => ({ terminals: [], literal: new Map(), param: undefined, optional: undefined, wildcards: [] })

/** Static patterns (every segment a literal) are keyed by their normalized path; everything else is in the trie. */
function staticKey(segments: readonly Segment[]): string {
  return segments.length === 0 ? '/' : `/${segments.map((segment) => (segment.kind === 'literal' ? segment.value : '')).join('/')}`
}

/** A route with its position in the sorted table, so candidates from the map and the trie can be merged back in order. */
interface Indexed<T> {
  readonly index: number
  readonly route: T
}

/**
 * Builds a matcher for a table already sorted by `compareSpecificity`. Static routes use an O(1) map keyed by
 * path; dynamic routes use a segment trie. The result matches `matchRoute` exactly: candidates are tried in
 * table order, so the winner and the `Allow` list are the same.
 */
export function createRouteMatcher<T extends { readonly method: string; readonly compiled: CompiledPattern }>(table: readonly T[]): RouteMatcher<T> {
  const statics = new Map<string, Indexed<T>[]>()
  const root = newNode<Indexed<T>>()
  let minDynamicIndex = Infinity
  table.forEach((route, index) => {
    const entry: Indexed<T> = { index, route }
    if (route.compiled.segments.every((segment) => segment.kind === 'literal')) {
      const key = staticKey(route.compiled.segments)
      const bucket = statics.get(key)
      if (bucket === undefined) statics.set(key, [entry])
      else bucket.push(entry)
    } else {
      if (index < minDynamicIndex) minDynamicIndex = index
      insert(root, entry)
    }
  })

  return {
    match(method, path) {
      const staticBucket = statics.get(path.length === 0 ? '/' : `/${path.join('/')}`)
      // Fast path: when a static route matches the method before any dynamic route in table order, skip the trie walk.
      if (staticBucket !== undefined) {
        for (const entry of staticBucket) {
          if (entry.index >= minDynamicIndex) break
          if (entry.route.method === method || (method === 'HEAD' && entry.route.method === 'GET')) {
            return { type: 'match', route: entry.route, params: Object.create(null) as Record<string, string> }
          }
        }
      }
      if (minDynamicIndex === Infinity) {
        if (staticBucket === undefined) return { type: 'not-found' }
        return pick(staticBucket, method, path)
      }
      const candidates = collect(staticBucket, root, path)
      return pick(candidates, method, path)
    },
  }
}

function insert<T extends { readonly route: { readonly compiled: CompiledPattern } }>(root: TrieNode<T>, entry: T): void {
  let node = root
  for (const segment of entry.route.compiled.segments) {
    if (segment.kind === 'literal') {
      let next = node.literal.get(segment.value)
      if (next === undefined) {
        next = newNode<T>()
        node.literal.set(segment.value, next)
      }
      node = next
    } else if (segment.kind === 'param') {
      if (segment.optional) {
        node.optional ??= newNode<T>()
        node = node.optional
      } else {
        node.param ??= newNode<T>()
        node = node.param
      }
    } else {
      node.wildcards.push(entry)
      return
    }
  }
  node.terminals.push(entry)
}

/**
 * Every route whose pattern structurally matches `path`, in table order. A node is visited at most once per
 * path position, so a route is never collected twice.
 */
function collect<T extends { readonly index: number; readonly route: { readonly compiled: CompiledPattern } }>(
  staticBucket: readonly T[] | undefined,
  root: TrieNode<T>,
  path: readonly string[],
): T[] {
  const found: T[] = staticBucket === undefined ? [] : [...staticBucket]
  walk(root, path, 0, found)
  return found.length <= 1 ? found : found.toSorted((a, b) => a.index - b.index)
}

function walk<T extends { readonly route: { readonly compiled: CompiledPattern } }>(node: TrieNode<T>, path: readonly string[], index: number, found: T[]): void {
  if (index === path.length) found.push(...node.terminals)
  const value = path[index]
  if (value !== undefined) {
    const literal = node.literal.get(value)
    if (literal !== undefined) walk(literal, path, index + 1, found)
    if (node.param !== undefined && value !== '') walk(node.param, path, index + 1, found)
    // An optional param present in the path consumes this segment, like a required one.
    if (node.optional !== undefined && value !== '') walk(node.optional, path, index + 1, found)
    for (const entry of node.wildcards) found.push(entry)
  }
  // An optional param absent from the path is skipped: its node is reached without consuming a segment.
  if (node.optional !== undefined) walk(node.optional, path, index, found)
}

/** Applies `matchRoute`'s rules to the structural candidates, in table order. */
function pick<T extends { readonly route: { readonly method: string; readonly compiled: CompiledPattern } }>(
  candidates: readonly T[],
  method: string,
  path: readonly string[],
): MatchResult<T['route']> {
  const allow = new Set<string>()
  for (const { route } of candidates) {
    const params = matchPattern(route.compiled, path)
    if (params === undefined) continue
    if (route.method === method || (method === 'HEAD' && route.method === 'GET')) return { type: 'match', route, params }
    allow.add(route.method)
    if (route.method === 'GET') allow.add('HEAD')
  }
  if (allow.size === 0) return { type: 'not-found' }
  return { type: 'method-not-allowed', allow: [...allow].toSorted() }
}

/**
 * Finds the route for `method` + decoded `path` in a table already sorted by `compareSpecificity`.
 * `HEAD` falls back to `GET` routes. A path that exists under other methods gives the `Allow` list.
 */
export function matchRoute<T extends { readonly method: string; readonly compiled: CompiledPattern }>(
  table: readonly T[],
  method: string,
  path: readonly string[],
): MatchResult<T> {
  const allow = new Set<string>()
  for (const route of table) {
    const params = matchPattern(route.compiled, path)
    if (params === undefined) continue
    if (route.method === method || (method === 'HEAD' && route.method === 'GET')) return { type: 'match', route, params }
    allow.add(route.method)
    if (route.method === 'GET') allow.add('HEAD')
  }
  if (allow.size === 0) return { type: 'not-found' }
  return { type: 'method-not-allowed', allow: [...allow].toSorted() }
}
