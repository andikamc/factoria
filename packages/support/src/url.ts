/**
 * URL helpers: joining path segments, merging query parameters, trailing slashes, and the open-redirect check.
 * Built on the WHATWG `URL` and `URLSearchParams`; the only string handling is the scheme test and the removal of
 * the characters browsers ignore.
 */
import { hostName, matchHost } from './net.ts'

/** A query value: `null` keeps the key with an empty value, `undefined` skips it, an array repeats the key. */
export type QueryParams = Readonly<
  Record<string, string | number | boolean | null | undefined | readonly (string | number | boolean)[]>
>

/** What an open-redirect check accepts besides same-origin paths. */
export interface RedirectOptions {
  /** Host names for absolute http(s) targets: exact (`app.example.com`) or `.example.com` for the domain and its subdomains. Ports are ignored. */
  readonly allowedHosts?: readonly string[]
  /** Exact http(s) origins (`https://app.example.com:8443`) for absolute targets. Scheme and port must match. */
  readonly allowedOrigins?: readonly string[]
}

type Form = 'absolute' | 'root' | 'relative'

const BASE = 'http://placeholder.invalid'
const BASE_ORIGIN = new URL(BASE).origin
/** A URL scheme (`https:`, `javascript:`). */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i
/** A path segment made only of dots, in any percent-encoded mix. The WHATWG parser removes these, so they would move the path. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i

const isControl = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return code < 0x20 || code === 0x7f
}

const hasControl = (text: string): boolean => [...text].some(isControl)

/** The text without control characters and spaces: how a browser reads a scheme or a leading `//`. */
const visible = (text: string): string => [...text].filter((char) => !isControl(char) && char !== ' ').join('')

/** Whether `value` starts with a scheme (`https:`, `mailto:`, `javascript:`). The empty string does not. */
export function isAbsoluteUrl(value: string): boolean {
  return typeof value === 'string' && SCHEME.test(visible(value))
}

/** Whether `value` is a relative reference: no scheme, and not protocol-relative (`//host`, `/\host`). `''` is relative. */
export function isRelativeUrl(value: string): boolean {
  if (typeof value !== 'string' || isAbsoluteUrl(value)) return false
  return !/^[\\/]{2}/.test(visible(value))
}

/**
 * Reads a URL given as an absolute URL, a root-relative path (`/a`), or a relative reference (`a?b=1`). Whitespace,
 * control characters, backslashes, protocol-relative forms and dot segments are refused: the URL parser would strip
 * or rewrite them silently. A relative reference keeps its form in the output.
 */
function parseForm(input: string, name: string): { readonly url: URL; readonly form: Form } {
  if (typeof input !== 'string') throw new TypeError(`${name}: the URL must be a string`)
  if (input !== input.trim() || hasControl(input) || input.includes('\\')) {
    throw new TypeError(`${name}: ${JSON.stringify(input)} has whitespace, a control character or a backslash`)
  }
  if (/^[/]{2}/.test(input)) throw new TypeError(`${name}: ${JSON.stringify(input)} is protocol-relative`)
  const path = input.replace(/^[a-z][a-z0-9+.-]*:(\/\/[^/?#]*)?/i, '').split(/[?#]/)[0] ?? ''
  if (path.split('/').some((part) => DOT_SEGMENT.test(part))) {
    throw new TypeError(`${name}: ${JSON.stringify(input)} has a dot segment`)
  }
  if (isAbsoluteUrl(input)) {
    if (!URL.canParse(input)) throw new TypeError(`${name}: ${JSON.stringify(input)} is not a valid absolute URL`)
    return { url: new URL(input), form: 'absolute' }
  }
  if (input.startsWith('/')) return { url: new URL(input, BASE), form: 'root' }
  return { url: new URL(`/${input}`, BASE), form: 'relative' }
}

/** The input's own form: absolute stays absolute, a root path stays a root path, a relative reference stays relative. */
function formOf(url: URL, form: Form): string {
  if (form === 'absolute') return url.href
  const text = `${url.pathname}${url.search}${url.hash}`
  return form === 'root' ? text : text.slice(1)
}

/**
 * Joins path segments onto `base` with exactly one `/` between parts. The base keeps its scheme and host. Its query is
 * kept only when no segment has its own: a segment's `?query` replaces it, and a segment's `#hash` replaces the hash.
 * A segment that would leave the base throws a TypeError naming it: one containing `..` or a dot segment (`.`, `%2e`),
 * a scheme (`http:`), a leading `//`, a backslash, or a control character.
 */
export function joinUrl(base: string, ...segments: readonly string[]): string {
  const { url, form } = parseForm(base, 'joinUrl')
  let path = url.pathname
  let search = url.search
  let hash = url.hash
  for (const [index, segment] of segments.entries()) {
    if (typeof segment !== 'string') throw new TypeError(`joinUrl: segment ${index} must be a string`)
    const refuse = (): never => {
      throw new TypeError(`joinUrl: segment ${index} ${JSON.stringify(segment)} would leave the base URL`)
    }
    if (segment.includes('..') || segment.startsWith('//') || segment.includes('\\') || hasControl(segment)) refuse()
    if (SCHEME.test(segment.replace(/^\/+/, ''))) refuse()
    const cut = segment.search(/[?#]/)
    const pathPart = (cut === -1 ? segment : segment.slice(0, cut)).replace(/^\/+/, '').replace(/\/{2,}/g, '/')
    const tail = cut === -1 ? '' : segment.slice(cut)
    if (pathPart.split('/').some((part) => DOT_SEGMENT.test(part))) refuse()
    if (pathPart !== '') path = `${path.replace(/\/+$/, '')}/${pathPart}`
    if (tail.startsWith('?')) search = tail.includes('#') ? tail.slice(0, tail.indexOf('#')) : tail
    if (tail.includes('#')) hash = tail.slice(tail.indexOf('#'))
  }
  url.pathname = path
  url.search = search
  url.hash = hash
  return formOf(url, form)
}

/**
 * Sets query parameters on a URL and keeps its hash. A key given a value replaces its values in place. An array
 * repeats the key (an empty array removes it), `null` gives an empty value, and `undefined` skips the key. The input's
 * form is kept: an absolute URL stays absolute, a root path stays a root path, a relative reference stays relative.
 */
export function withQuery(url: string, params: QueryParams): string {
  const { url: target, form } = parseForm(url, 'withQuery')
  const patched = new Map<string, string[]>()
  for (const [key, value] of Object.entries(params)) if (value !== undefined) patched.set(key, queryValues(value))
  if (patched.size === 0) return formOf(target, form)
  // A patched key is written where its first existing pair was, so re-applying the same params changes nothing.
  const next = new URLSearchParams()
  const placed = new Set<string>()
  for (const [key, value] of target.searchParams) {
    const values = patched.get(key)
    if (values === undefined) next.append(key, value)
    else if (!placed.has(key)) {
      placed.add(key)
      for (const item of values) next.append(key, item)
    }
  }
  for (const [key, values] of patched) if (!placed.has(key)) for (const item of values) next.append(key, item)
  target.search = next.toString()
  return formOf(target, form)
}

function queryValues(value: string | number | boolean | null | readonly (string | number | boolean)[]): string[] {
  if (value === null) return ['']
  if (typeof value === 'object') return value.map(String)
  return [String(value)]
}

/** Adds a `/` to the path when it has none. The query and hash are left as they are. */
export function withTrailingSlash(url: string): string {
  const { url: target, form } = parseForm(url, 'withTrailingSlash')
  if (!target.pathname.endsWith('/')) target.pathname = `${target.pathname}/`
  return formOf(target, form)
}

/** Removes every trailing `/` from the path; the root stays `/`. The query and hash are left as they are. */
export function withoutTrailingSlash(url: string): string {
  const { url: target, form } = parseForm(url, 'withoutTrailingSlash')
  target.pathname = target.pathname.replace(/\/+$/, '') || '/'
  return formOf(target, form)
}

/** The origins of the allow-list entries. A path in an entry is ignored; a non-http(s) entry throws a TypeError. */
function originsOf(entries: readonly string[]): string[] {
  return entries.map((entry) => {
    const url = URL.canParse(entry) ? new URL(entry) : undefined
    if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      throw new TypeError(`allowedOrigins entry ${JSON.stringify(entry)} must be an http(s) origin`)
    }
    return url.origin
  })
}

/**
 * True for a redirect target that is safe to send a browser to: a path that starts with one `/` (not `//` or `/\`),
 * or an absolute `http://` or `https://` URL whose origin is in `allowedOrigins` or whose host is in `allowedHosts`.
 * Refused: the empty string, leading or trailing whitespace, any control character, a backslash, percent-encoding that
 * decodes to one of those or to a leading `//`, every other scheme (`javascript:`, `data:`, `vbscript:`, `file:`), and
 * userinfo (`https://allowed.com@evil.com`). Hosts are compared after WHATWG parsing, so IDN hosts match as punycode.
 */
export function isSafeRedirect(target: string, options: RedirectOptions = {}): boolean {
  if (typeof target !== 'string' || target === '' || target !== target.trim() || hasControl(target)) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(target)
  } catch {
    return false
  }
  if (hasControl(decoded) || decoded.includes('\\') || decoded.startsWith('//')) return false
  if (SCHEME.test(target)) return isAllowedAbsolute(target, options)
  return target.startsWith('/') && new URL(target, BASE).origin === BASE_ORIGIN
}

function isAllowedAbsolute(target: string, options: RedirectOptions): boolean {
  if (!/^https?:\/\//i.test(target) || !URL.canParse(target)) return false
  const authority = target.slice(target.indexOf('//') + 2).split(/[/?#]/)[0] ?? ''
  if (authority.includes('@')) return false
  const url = new URL(target)
  if (url.username !== '' || url.password !== '') return false
  if (options.allowedOrigins !== undefined && originsOf(options.allowedOrigins).includes(url.origin)) return true
  return matchHost(hostName(url.hostname), options.allowedHosts ?? [])
}

/**
 * `target` when `isSafeRedirect` accepts it, otherwise `fallback`. The fallback is checked with the same options, and
 * a TypeError is thrown when it is itself unsafe, so a misconfigured fallback fails at the call and not in a browser.
 */
export function safeRedirect(target: string, fallback: string, options: RedirectOptions = {}): string {
  if (!isSafeRedirect(fallback, options)) {
    throw new TypeError(`safeRedirect: the fallback ${JSON.stringify(fallback)} is not a safe redirect target`)
  }
  return isSafeRedirect(target, options) ? target : fallback
}
