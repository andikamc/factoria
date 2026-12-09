/**
 * Static route extractor and build-time conflict detector. It reads router calls straight from the source tokens, so a
 * route in a comment or a string is never reported, and it finds nothing at runtime: the router's own checks stay the
 * authority at boot.
 */
import type { CompilerDiagnostic, RouteManifestEntry } from './contracts.ts'
import { createDiagnostic } from './diagnostics.ts'
import { tokenize } from './lexer.ts'
import type { Token } from './lexer.ts'

/** Router method names and the HTTP method each one registers. `any` matches every method. */
const METHODS: ReadonlyMap<string, string> = new Map([
  ['get', 'GET'],
  ['post', 'POST'],
  ['put', 'PUT'],
  ['patch', 'PATCH'],
  ['delete', 'DELETE'],
  ['head', 'HEAD'],
  ['options', 'OPTIONS'],
  ['any', 'ANY'],
])

/** A group scope: the token range of its call and its static prefix and version. `prefix` is `null` when not static. */
interface GroupScope {
  readonly start: number
  readonly end: number
  readonly prefix: string | null
  readonly version: string | number | undefined
}

/** The properties of an object literal. A key maps to its single literal token, or to `null` when the value is an expression. */
type ObjectLiteral = ReadonlyMap<string, Token | null>

/** Removes the quotes of a string token. */
function unquote(token: Token): string {
  return token.text.slice(1, -1)
}

/** Whether the word at `index` is a method call, `.name(`, with the call's `(` right after it. */
function isMethodCall(tokens: readonly Token[], index: number): boolean {
  const previous = tokens[index - 1]
  const next = tokens[index + 1]
  return previous?.kind === 'punct' && previous.text === '.' && next?.kind === 'punct' && next.text === '('
}

/** Pairs every opening bracket with its closing one, keyed by the opening token's index. */
function matchBrackets(tokens: readonly Token[]): ReadonlyMap<number, number> {
  const pairs = new Map<number, number>()
  const open: number[] = []
  tokens.forEach((token, index) => {
    if (token.kind !== 'punct') return
    if (token.text === '(' || token.text === '[' || token.text === '{') {
      open.push(index)
    } else if (token.text === ')' || token.text === ']' || token.text === '}') {
      const start = open.pop()
      if (start !== undefined) pairs.set(start, index)
    }
  })
  return pairs
}

/**
 * Reads the properties of the object literal opening at `open`. Only keys of its own level are read; a value that is a
 * single string or number literal is kept, any other value is recorded as `null`.
 */
function readObjectLiteral(tokens: readonly Token[], open: number, closes: ReadonlyMap<number, number>): ObjectLiteral {
  const props = new Map<string, Token | null>()
  const close = closes.get(open)
  if (close === undefined) return props
  let depth = 0
  for (let k = open + 1; k < close; k++) {
    const token = tokens[k]!
    if (token.kind === 'punct' && (token.text === '{' || token.text === '(' || token.text === '[')) {
      depth++
      continue
    }
    if (token.kind === 'punct' && (token.text === '}' || token.text === ')' || token.text === ']')) {
      depth--
      continue
    }
    if (depth !== 0 || (token.kind !== 'word' && token.kind !== 'string')) continue
    const colon = tokens[k + 1]
    if (colon?.kind !== 'punct' || colon.text !== ':') continue
    const key = token.kind === 'string' ? unquote(token) : token.text
    const value = tokens[k + 2]
    const after = tokens[k + 3]
    const isLiteral = value !== undefined && (value.kind === 'string' || value.kind === 'number')
    const ends = (k + 3 === close) || (after?.kind === 'punct' && after.text === ',')
    props.set(key, isLiteral && ends ? value : null)
  }
  return props
}

/** A version as written: a number stays a number, a string stays a string. */
function versionOf(token: Token): string | number {
  return token.kind === 'number' ? Number(token.text) : unquote(token)
}

/** Reads every `.group(...)` call: a string prefix, or an options object with `prefix` and `version`. */
function readGroups(tokens: readonly Token[], closes: ReadonlyMap<number, number>): GroupScope[] {
  const scopes: GroupScope[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.kind !== 'word' || token.text !== 'group' || !isMethodCall(tokens, index)) continue
    const open = index + 1
    const end = closes.get(open)
    if (end === undefined) continue
    const first = tokens[open + 1]
    let prefix: string | null = null
    let version: string | number | undefined
    if (first?.kind === 'string') {
      prefix = unquote(first)
    } else if (first?.kind === 'punct' && first.text === '{') {
      const props = readObjectLiteral(tokens, open + 1, closes)
      const prefixToken = props.get('prefix')
      if (prefixToken === undefined) prefix = ''
      else if (prefixToken?.kind === 'string') prefix = unquote(prefixToken)
      const versionToken = props.get('version')
      if (versionToken !== undefined && versionToken !== null) version = versionOf(versionToken)
    }
    scopes.push({ start: open, end, prefix, version })
  }
  return scopes
}

/** Joins a group prefix and a route path into one `/`-separated path with no empty or trailing segment. */
function joinPath(prefix: string, path: string): string {
  return '/' + [...prefix.split('/'), ...path.split('/')].filter((segment) => segment !== '').join('/')
}

/**
 * The canonical form of a path for conflict checks: a parameter `:name` becomes `:*`, an optional `:name?` becomes `:*?`
 * and a wildcard `*name` becomes `:**`, so `/users/:id` and `/users/:userId` are the same route shape.
 */
export function canonicalPath(path: string): string {
  const segments = path.split('/').filter((segment) => segment !== '')
  return '/' + segments.map(canonicalSegment).join('/')
}

function canonicalSegment(segment: string): string {
  if (segment.startsWith('*')) return ':**'
  if (segment.startsWith(':')) return segment.endsWith('?') ? ':*?' : ':*'
  return segment
}

/**
 * Extracts the static routes of one module's source: `.get`, `.post`, `.put`, `.patch`, `.delete`, `.head`, `.options`
 * and `.any` calls whose first argument is a literal path starting with `/`. An options object `{ name, version }` sets
 * the route's name and version; `.group(prefix, …)` and `.group({ prefix, version }, …)` add a prefix and a version to
 * every route inside the callback, nested groups included, and the innermost version wins. A route under a group whose
 * prefix or version is not a literal is skipped, because its path cannot be known statically.
 */
export function extractRoutes(source: string, file: string): RouteManifestEntry[] {
  const tokens = tokenize(source)
  const closes = matchBrackets(tokens)
  const groups = readGroups(tokens, closes)
  const routes: RouteManifestEntry[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    const method = token.kind === 'word' ? METHODS.get(token.text) : undefined
    if (method === undefined || !isMethodCall(tokens, index)) continue
    const path = tokens[index + 2]
    if (path?.kind !== 'string' || !unquote(path).startsWith('/')) continue

    let name: string | undefined
    let version: string | number | undefined
    let dynamic = false
    if (tokens[index + 3]?.kind === 'punct' && tokens[index + 3]!.text === ',' && tokens[index + 4]?.kind === 'punct' && tokens[index + 4]!.text === '{') {
      const props = readObjectLiteral(tokens, index + 4, closes)
      const nameToken = props.get('name')
      if (nameToken?.kind === 'string') name = unquote(nameToken)
      const versionToken = props.get('version')
      if (versionToken === null) dynamic = true
      else if (versionToken !== undefined) version = versionOf(versionToken)
    }

    // Groups are read outermost first, so an inner group's version overrides an outer one. A route's own version wins over every group.
    let prefix = ''
    let groupVersion: string | number | undefined
    for (const scope of groups) {
      if (scope.start >= index || index >= scope.end) continue
      if (scope.prefix === null) dynamic = true
      else prefix += scope.prefix
      if (scope.version !== undefined) groupVersion = scope.version
    }
    version ??= groupVersion
    if (dynamic) continue

    const full = joinPath(prefix, unquote(path))
    routes.push({
      method,
      path: full,
      normalizedPath: canonicalPath(full),
      file,
      line: token.line,
      column: token.column,
      ...(name === undefined ? {} : { name }),
      ...(version === undefined ? {} : { version }),
    })
  }
  return routes
}

/**
 * Finds routes that cannot both be served: two routes with the same normalized path and version, where the methods are
 * equal or either is `ANY`. Each later route of a conflicting pair gets a `warning` diagnostic that names the earlier
 * route's file and line. Warnings do not fail a build.
 */
export function detectRouteConflicts(routes: readonly RouteManifestEntry[]): CompilerDiagnostic[] {
  const buckets = new Map<string, RouteManifestEntry[]>()
  for (const route of routes) {
    const key = `${route.normalizedPath}\u0000${route.version ?? ''}`
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [route])
    else bucket.push(route)
  }
  const diagnostics: CompilerDiagnostic[] = []
  for (const bucket of buckets.values()) {
    for (let later = 1; later < bucket.length; later++) {
      const route = bucket[later]!
      const earlier = bucket.slice(0, later).find((other) => other.method === route.method || other.method === 'ANY' || route.method === 'ANY')
      if (earlier === undefined) continue
      const sameShape = earlier.path === route.path ? '' : ` (parameter names differ: ${earlier.path})`
      diagnostics.push(
        createDiagnostic({
          code: 'FCT_E098',
          severity: 'warning',
          file: route.file,
          line: route.line,
          column: route.column,
          message: `Route ${route.method} ${route.path} conflicts with ${earlier.method} ${earlier.path} at ${earlier.file}:${earlier.line}${sameShape}`,
          hint: 'Keep one of the routes, or give them different versions. The first route that matches a request wins.',
        }),
      )
    }
  }
  return diagnostics
}
