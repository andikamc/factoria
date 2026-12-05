/**
 * Bounded caches, object helpers, slugs, parsing of durations and sizes, and stable JSON.
 * No Node built-ins: this subpath runs anywhere.
 */

/** Options for {@link createLru}. */
export interface LruOptions<K, V> {
  /** Maximum number of entries. Must be a positive integer. */
  readonly max: number
  /** Default time-to-live for an entry, in milliseconds. Omit for no expiry. */
  readonly ttlMs?: number
  /** Clock used for expiry, so a test can move time without waiting. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Called with the key and value of an entry that leaves the cache, whether evicted or expired. */
  readonly onEvict?: (key: K, value: V) => void
}

/** A bounded, least-recently-used cache. See {@link createLru}. */
export interface LruCache<K, V> {
  /** The value for `key`, marking it most recently used. `undefined` when absent or expired. */
  get(key: K): V | undefined
  /** The value for `key` without changing its position. */
  peek(key: K): V | undefined
  /** Stores `value`; `ttlMs` overrides the cache default for this entry. */
  set(key: K, value: V, options?: { readonly ttlMs?: number }): void
  /** Whether a live entry exists for `key`. */
  has(key: K): boolean
  /** Removes `key` and returns whether it was present. */
  delete(key: K): boolean
  /** Removes every entry. */
  clear(): void
  /** Drops every expired entry and returns how many were dropped. */
  prune(): number
  /** The live keys, most recently used last. */
  keys(): K[]
  /** The live values, most recently used last. */
  values(): V[]
  /** The live entries, most recently used last. */
  entries(): [K, V][]
  /** The number of live entries. */
  readonly size: number
}

interface LruEntry<V> {
  value: V
  expiresAt: number | undefined
}

/**
 * A bounded cache that evicts the least recently used entry first, with optional per-entry expiry. A `Map` keeps
 * insertion order, so re-inserting a key on `get` moves it to the end and the first key is always the coldest.
 *
 * Throws a `RangeError` for a `max` that is not a positive integer, or a `ttlMs` that is negative.
 */
export function createLru<K, V>(options: LruOptions<K, V>): LruCache<K, V> {
  if (!Number.isInteger(options.max) || options.max < 1) throw new RangeError(`max must be a positive integer, got ${options.max}`)
  const defaultTtl = options.ttlMs
  if (defaultTtl !== undefined && (!Number.isFinite(defaultTtl) || defaultTtl < 0)) {
    throw new RangeError(`ttlMs must be a non-negative number, got ${defaultTtl}`)
  }
  const now = options.now ?? Date.now
  const entries = new Map<K, LruEntry<V>>()

  const isExpired = (entry: LruEntry<V>): boolean => entry.expiresAt !== undefined && entry.expiresAt <= now()

  function drop(key: K, entry: LruEntry<V>): void {
    entries.delete(key)
    options.onEvict?.(key, entry.value)
  }

  function get(key: K): V | undefined {
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    if (isExpired(entry)) {
      drop(key, entry)
      return undefined
    }
    // Re-insert to move the key to the end: that is the whole of the LRU order.
    entries.delete(key)
    entries.set(key, entry)
    return entry.value
  }

  function set(key: K, value: V, setOptions?: { readonly ttlMs?: number }): void {
    const ttl = setOptions?.ttlMs ?? defaultTtl
    const existing = entries.get(key)
    if (existing !== undefined) entries.delete(key)
    entries.set(key, { value, expiresAt: ttl === undefined ? undefined : now() + ttl })
    while (entries.size > options.max) {
      const coldest = entries.keys().next()
      if (coldest.done === true) break
      const evicted = entries.get(coldest.value)!
      drop(coldest.value, evicted)
    }
  }

  return {
    get,
    peek(key) {
      const entry = entries.get(key)
      if (entry === undefined) return undefined
      if (isExpired(entry)) {
        drop(key, entry)
        return undefined
      }
      return entry.value
    },
    set,
    has(key) {
      return this.peek(key) !== undefined
    },
    delete(key) {
      const entry = entries.get(key)
      if (entry === undefined) return false
      drop(key, entry)
      return true
    },
    clear() {
      for (const [key, entry] of entries) options.onEvict?.(key, entry.value)
      entries.clear()
    },
    prune() {
      let dropped = 0
      for (const [key, entry] of Array.from(entries)) {
        if (!isExpired(entry)) continue
        drop(key, entry)
        dropped++
      }
      return dropped
    },
    keys() {
      return [...entries].filter(([, entry]) => !isExpired(entry)).map(([key]) => key)
    },
    values() {
      return [...entries].filter(([, entry]) => !isExpired(entry)).map(([, entry]) => entry.value)
    },
    entries() {
      return [...entries].filter(([, entry]) => !isExpired(entry)).map(([key, entry]) => [key, entry.value] as [K, V])
    },
    get size() {
      let count = 0
      for (const entry of entries.values()) if (!isExpired(entry)) count++
      return count
    },
  }
}

/** `source` without the listed keys, as a new object. `source` is not changed. */
export function omit<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Omit<T, K> {
  const excluded = new Set<PropertyKey>(keys as readonly PropertyKey[])
  const result: Record<PropertyKey, unknown> = {}
  for (const key of Reflect.ownKeys(source)) {
    if (excluded.has(key)) continue
    result[key] = (source as Record<PropertyKey, unknown>)[key]
  }
  return result as Omit<T, K>
}

/** `source` restricted to the listed keys that it actually has, as a new object. `source` is not changed. */
export function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  const result: Record<PropertyKey, unknown> = {}
  for (const key of keys) {
    if (key in source) result[key] = source[key]
  }
  return result as Pick<T, K>
}

/** A key that a deep merge must never copy: assigning it would change a prototype instead of a property. */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Merges plain objects recursively into a new object. Later sources win. `undefined` never overwrites an existing
 * value, and the keys `__proto__`, `constructor` and `prototype` are skipped at every depth, so a merge of parsed
 * JSON cannot pollute a prototype. Arrays and class instances are copied by reference rather than merged.
 */
export function deepMerge<T extends Record<string, unknown>>(target: T, ...sources: readonly (Record<string, unknown> | undefined)[]): T {
  const result: Record<string, unknown> = { ...target }
  for (const source of sources) {
    if (source === undefined || source === null) continue
    for (const key of Object.keys(source)) {
      if (UNSAFE_KEYS.has(key)) continue
      const incoming = source[key]
      if (incoming === undefined) continue
      const current = result[key]
      result[key] = isPlainRecord(current) && isPlainRecord(incoming) ? deepMerge(current, incoming) : incoming
    }
  }
  return result as T
}

/** A plain object, for the merge test above: `isPlainObject` without the import cycle. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value) as object | null
  return prototype === Object.prototype || prototype === null
}

/** Options for {@link slugify}. */
export interface SlugifyOptions {
  /** The character between words. Default `-`. */
  readonly separator?: string
  /** Truncates the result to this many characters, without splitting a multi-byte character. */
  readonly maxLength?: number
  /** Keeps combining marks (accents) instead of stripping them. Default `false`. */
  readonly keepMarks?: boolean
}

/**
 * Turns text into a URL slug: lowercases, normalises to NFKD, drops combining marks unless `keepMarks`, replaces
 * every run of characters that is not a letter, a digit or the separator with the separator, and trims it.
 * `slugify('Café Ñandú')` → `cafe-nandu`.
 */
export function slugify(text: string, options: SlugifyOptions = {}): string {
  const separator = options.separator ?? '-'
  let value = text.normalize(options.keepMarks === true ? 'NFC' : 'NFKD')
  if (options.keepMarks !== true) value = value.replaceAll(/\p{M}+/gu, '')
  const escaped = separator.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
  value = value
    .toLowerCase()
    .replaceAll(new RegExp(`[^\\p{L}\\p{N}]+`, 'gu'), separator)
    .replaceAll(new RegExp(`^${escaped}+|${escaped}+$`, 'g'), '')
  if (options.maxLength !== undefined && options.maxLength > 0 && value.length > options.maxLength) {
    value = value.slice(0, options.maxLength).replace(new RegExp(`${escaped}+$`), '')
  }
  return value
}

const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  msec: 1,
  msecs: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
}

/**
 * Parses a duration such as `2h 30min`, `90s`, `1500ms` or `1d 4h` into milliseconds. Units are case-insensitive
 * and may be separated by spaces. A bare number is taken as milliseconds. Throws a `RangeError` for text it cannot
 * read, or a unit it does not know.
 */
export function parseDuration(text: string): number {
  const trimmed = text.trim().toLowerCase()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  let total = 0
  let matched = 0
  for (const match of trimmed.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
    const amount = Number(match[1])
    const unit = match[2]!
    const factor = DURATION_UNITS[unit]
    if (factor === undefined) throw new RangeError(`Unknown duration unit "${unit}" in "${text}".`)
    total += amount * factor
    matched += match[0].length
  }
  if (matched === 0) throw new RangeError(`Cannot read "${text}" as a duration.`)
  return Math.round(total)
}

const BYTE_UNITS: Readonly<Record<string, number>> = {
  b: 1,
  byte: 1,
  bytes: 1,
  kb: 1_000,
  kib: 1_024,
  mb: 1_000 ** 2,
  mib: 1_024 ** 2,
  gb: 1_000 ** 3,
  gib: 1_024 ** 3,
  tb: 1_000 ** 4,
  tib: 1_024 ** 4,
}

/**
 * Parses a size such as `1.5 MB`, `512kb` or `2 GiB` into bytes. `KB`/`MB`/`GB`/`TB` are decimal (1000), the `iB`
 * forms are binary (1024). A bare number is taken as bytes. Throws a `RangeError` for text it cannot read or a unit
 * it does not know.
 */
export function parseBytes(text: string): number {
  const trimmed = text.trim().toLowerCase()
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(trimmed)
  if (match === null) throw new RangeError(`Cannot read "${text}" as a size.`)
  const unit = match[2]!
  const factor = BYTE_UNITS[unit]
  if (factor === undefined) throw new RangeError(`Unknown size unit "${unit}" in "${text}".`)
  return Math.round(Number(match[1]) * factor)
}

/**
 * JSON with object keys sorted at every depth, so two structurally equal values produce the same string. Arrays keep
 * their order. This is the form a cache key or a signature input wants, where `JSON.stringify` would differ only by
 * the order the keys were written in.
 */
export function stableStringify(value: unknown): string {
  const write = (node: unknown): string => {
    if (node === null || node === undefined) return 'null'
    if (typeof node === 'number') return Number.isFinite(node) ? String(node) : 'null'
    if (typeof node === 'boolean') return node ? 'true' : 'false'
    if (typeof node === 'string') return JSON.stringify(node)
    if (typeof node === 'bigint') return JSON.stringify(node.toString())
    if (Array.isArray(node)) return `[${node.map((item) => write(item)).join(',')}]`
    if (typeof node === 'object') {
      const record = node as Record<string, unknown>
      const keys = Object.keys(record).toSorted()
      return `{${keys.map((key) => `${JSON.stringify(key)}:${write(record[key])}`).join(',')}}`
    }
    // A function or a symbol has no JSON form; `JSON.stringify` drops it, and so does this.
    return 'null'
  }
  return write(value)
}
