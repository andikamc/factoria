/**
 * Data helpers shared by the packages: a bounded LRU cache with optional TTL, a prototype-safe deep merge, `pick` and
 * `omit`, one `slugify` with the two mark-handling modes the packages used, and parsers for the durations and byte
 * sizes that core formats. Dependency-free. Node already has `Object.groupBy`, `structuredClone`,
 * `util.isDeepStrictEqual`, `crypto.randomUUIDv7` and `RegExp.escape`, so none of them is repeated here.
 */
import { isPlainObject } from './index.ts'

type Bag = Record<PropertyKey, unknown>

const MAX_SAFE = Number.MAX_SAFE_INTEGER

function setOwn(target: Bag, key: PropertyKey, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function ttlOf(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive finite number of milliseconds, got ${String(value)}`)
  return value
}

/** Why an entry left an {@link createLru} cache. */
export type LruEvictReason = 'capacity' | 'expired' | 'deleted'

/** Options of {@link createLru}. */
export interface LruOptions<K, V> {
  /** Most entries the cache holds. A positive integer. */
  readonly max: number
  /** Lifetime of every entry in milliseconds unless `set` gives its own. Omitted: entries never expire. */
  readonly ttlMs?: number
  /** Clock in milliseconds. Defaults to `Date.now`; tests inject one. */
  readonly now?: () => number
  /**
   * Called after an entry has left the cache, with why. A `set` that replaces a key does not call it, because the key
   * stays in the cache.
   */
  readonly onEvict?: (key: K, value: V, reason: LruEvictReason) => void
}

/** Options of {@link LruCache.set}. */
export interface LruSetOptions {
  /** Lifetime of this entry in milliseconds, overriding the cache default. */
  readonly ttlMs?: number
}

/** A bounded least-recently-used cache. Built by {@link createLru}. */
export interface LruCache<K, V> {
  /** The value for `key`, and the entry becomes the most recent. `undefined` when absent or expired. */
  get(key: K): V | undefined
  /** The value for `key` without changing its recency. `undefined` when absent or expired. */
  peek(key: K): V | undefined
  /** Stores `value`, most recent. Over `max`, the least recent entry is evicted. Returns the cache. */
  set(key: K, value: V, options?: LruSetOptions): this
  /** `true` when `key` is present and not expired. Does not change recency. */
  has(key: K): boolean
  /** Removes `key`. `true` when a live entry was removed. */
  delete(key: K): boolean
  /** Removes every entry. */
  clear(): void
  /**
   * Entries held, including expired ones that nothing has read or pruned yet. Call {@link LruCache.prune} to drop them.
   */
  readonly size: number
  /** Keys that are not expired, most recent first. Takes a snapshot when iteration starts. */
  keys(): IterableIterator<K>
  /** Values that are not expired, most recent first. Takes a snapshot when iteration starts. */
  values(): IterableIterator<V>
  /** `[key, value]` pairs that are not expired, most recent first. Takes a snapshot when iteration starts. */
  entries(): IterableIterator<[K, V]>
  /** Removes every expired entry and returns how many it removed. */
  prune(): number
}

interface Entry<V> {
  readonly value: V
  readonly expiresAt: number | undefined
}

/**
 * An LRU cache with optional TTL, O(1) for `get`, `peek`, `set`, `has` and `delete`. It relies on `Map` keeping
 * insertion order: the first key is the least recent, and a refresh deletes and re-inserts the key. A TTL is checked
 * when an entry is read or pruned; an expired entry is removed then and reported as `'expired'`.
 *
 * @example
 * const cache = createLru<string, User>({ max: 500, ttlMs: 60_000 })
 * cache.set(id, user)
 */
export function createLru<K, V>(options: LruOptions<K, V>): LruCache<K, V> {
  const { max, now = Date.now, onEvict } = options
  if (!Number.isInteger(max) || max < 1) throw new RangeError(`createLru: max must be a positive integer, got ${String(max)}`)
  const defaultTtl = options.ttlMs === undefined ? undefined : ttlOf(options.ttlMs, 'createLru: ttlMs')
  const store = new Map<K, Entry<V>>()

  const expired = (entry: Entry<V>): boolean => entry.expiresAt !== undefined && now() >= entry.expiresAt

  const drop = (key: K, entry: Entry<V>, reason: LruEvictReason): void => {
    store.delete(key)
    onEvict?.(key, entry.value, reason)
  }

  /** The entry for `key` when it is present and not expired; an expired one is removed on the way. */
  const live = (key: K): Entry<V> | undefined => {
    const entry = store.get(key)
    if (entry === undefined) return undefined
    if (expired(entry)) {
      drop(key, entry, 'expired')
      return undefined
    }
    return entry
  }

  function* liveEntries(): Generator<[K, V]> {
    const snapshot = Array.from(store).toReversed()
    for (const [key, entry] of snapshot) if (!expired(entry)) yield [key, entry.value]
  }

  const cache: LruCache<K, V> = {
    get(key) {
      const entry = live(key)
      if (entry === undefined) return undefined
      store.delete(key)
      store.set(key, entry)
      return entry.value
    },
    peek(key) {
      return live(key)?.value
    },
    set(key, value, setOptions = {}) {
      const ttl = setOptions.ttlMs === undefined ? defaultTtl : ttlOf(setOptions.ttlMs, 'set: ttlMs')
      store.delete(key)
      store.set(key, { value, expiresAt: ttl === undefined ? undefined : now() + ttl })
      while (store.size > max) {
        const oldest = store.keys().next()
        if (oldest.done) break
        const entry = store.get(oldest.value)
        if (entry !== undefined) drop(oldest.value, entry, expired(entry) ? 'expired' : 'capacity')
      }
      return cache
    },
    has(key) {
      return live(key) !== undefined
    },
    delete(key) {
      const entry = store.get(key)
      if (entry === undefined) return false
      const wasExpired = expired(entry)
      drop(key, entry, wasExpired ? 'expired' : 'deleted')
      return !wasExpired
    },
    clear() {
      for (const [key, entry] of store) drop(key, entry, expired(entry) ? 'expired' : 'deleted')
    },
    get size() {
      return store.size
    },
    *keys() {
      for (const [key] of liveEntries()) yield key
    },
    *values() {
      for (const [, value] of liveEntries()) yield value
    },
    *entries() {
      yield* liveEntries()
    },
    prune() {
      let removed = 0
      for (const [key, entry] of store) {
        if (!expired(entry)) continue
        drop(key, entry, 'expired')
        removed++
      }
      return removed
    },
  }
  return cache
}

/** Own enumerable keys, symbols included. */
function enumerableKeys(source: object): PropertyKey[] {
  return Reflect.ownKeys(source).filter((key) => Object.prototype.propertyIsEnumerable.call(source, key))
}

/**
 * A new object with only the listed own enumerable keys of `source`. A key `source` does not have is left out.
 * `source` is not changed.
 */
export function pick<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  const out: Bag = {}
  for (const key of keys) {
    if (Object.prototype.propertyIsEnumerable.call(source, key)) setOwn(out, key, (source as Bag)[key as PropertyKey])
  }
  return out as Pick<T, K>
}

/**
 * A new object with every own enumerable key of `source` except the listed ones. `source` is not changed.
 */
export function omit<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Omit<T, K> {
  const excluded = new Set<PropertyKey>(keys)
  const out: Bag = {}
  for (const key of enumerableKeys(source)) {
    if (!excluded.has(key)) setOwn(out, key, (source as Bag)[key])
  }
  return out as Omit<T, K>
}

// `__proto__` is the one that changes a prototype; `constructor` and `prototype` are the keys a merge walks into
// to reach one. Skipping them at every depth keeps a merged object free of prototype pollution.
const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function mergeInto(out: Bag, source: Bag, ancestors: ReadonlySet<object>): void {
  if (ancestors.has(source)) throw new TypeError('deepMerge: a source holds a circular reference')
  const path = new Set([...ancestors, source])
  for (const key of Object.keys(source)) {
    if (FORBIDDEN_MERGE_KEYS.has(key)) continue
    const value = source[key]
    if (value === undefined) {
      // `undefined` never overwrites a value; a key seen for the first time keeps its place with `undefined`.
      if (!Object.hasOwn(out, key)) out[key] = undefined
      continue
    }
    if (isPlainObject(value)) {
      const current: unknown = Object.hasOwn(out, key) ? out[key] : undefined
      // Only plain objects are copied by this function, so a plain object already in `out` is one of its own copies.
      const copy: Bag = isPlainObject(current) ? current : {}
      mergeInto(copy, value, path)
      out[key] = copy
    } else {
      // Arrays, Dates, Maps, class instances and primitives replace the value; they are referenced, not copied.
      out[key] = value
    }
  }
}

/**
 * Deep-merges plain objects into a NEW object; no input is changed. Later sources win. Plain objects merge
 * recursively; arrays, Dates, Maps, class instances and every other value replace what was there. An `undefined`
 * value never overwrites an existing one. The keys `__proto__`, `constructor` and `prototype` are skipped at every depth.
 * Arrays and class instances are shared with the inputs, not copied. Every `source` must be a plain object, and the
 * result is typed `T`: the sources are not checked against it.
 */
export function deepMerge<T extends object>(target: T, ...sources: readonly object[]): T {
  if (!isPlainObject(target)) throw new TypeError('deepMerge: the target must be a plain object')
  const out: Bag = {}
  mergeInto(out, target, new Set())
  for (const source of sources) {
    if (!isPlainObject(source)) throw new TypeError('deepMerge: every source must be a plain object')
    mergeInto(out, source, new Set())
  }
  return out as T
}

/** Options of {@link slugify}. */
export interface SlugifyOptions {
  /** Text between words. Default `'-'`. */
  readonly separator?: string
  /** Longest result in code points, separator included. Words are kept whole when possible; see {@link slugify}. */
  readonly maxLength?: number
  /**
   * `'non-latin'` (default) removes the Latin combining marks U+0300 to U+036F, as `taggable` does, and keeps every
   * other mark. `'none'` removes every combining mark, as `orm` does.
   */
  readonly keepMarks?: 'none' | 'non-latin'
}

/** `orm`'s pipeline, reproduced exactly: NFKD, drop every mark, lowercase, runs of non-letters and digits become `-`. */
function slugNone(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
}

/**
 * `taggable`'s pipeline, reproduced exactly: lowercase, NFKD, drop U+0300 to U+036F, runs of characters that are not
 * letters, digits or marks become `-`, then NFC. Kana voicing and Indic vowel signs survive.
 */
function slugNonLatin(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]+/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .normalize('NFC')
}

/**
 * Joins the words with `separator`. With `maxLength`, words are added while the result fits; a word that does not fit
 * ends the result, so the cut falls on a separator when one is in reach. A first word longer than `maxLength` is cut
 * inside. The result never ends with a separator.
 */
function join(words: readonly string[], separator: string, maxLength: number | undefined): string {
  if (maxLength === undefined) return words.join(separator)
  let out = ''
  for (const word of words) {
    const next = out === '' ? word : `${out}${separator}${word}`
    if (Array.from(next).length <= maxLength) {
      out = next
      continue
    }
    if (out === '') return Array.from(word).slice(0, maxLength).join('')
    break
  }
  return out
}

/**
 * A URL- and file-safe slug: letters and digits kept, every run of other characters becomes one separator, and the
 * ends are trimmed. Lowercased. `keepMarks` decides what happens to combining marks (see {@link SlugifyOptions}).
 *
 * The default is `'non-latin'`. For Latin text both modes give the same result, because every Latin accent is in
 * U+0300 to U+036F. They differ on other scripts: `'none'` drops the voicing of `が` (to `か`) and the vowel signs of
 * Hindi, so two different words can become one slug. `'non-latin'` keeps them, so the slugs stay apart.
 *
 * @example
 * slugify('Café Ñandú')                          // 'cafe-nandu'
 * slugify('がっこう', { keepMarks: 'none' })        // 'かっこう'
 * slugify('Hello World', { separator: '_' })     // 'hello_world'
 * slugify('one two three', { maxLength: 9 })     // 'one-two'
 */
export function slugify(text: string, options: SlugifyOptions = {}): string {
  if (typeof text !== 'string') throw new TypeError(`slugify: text must be a string, got ${typeof text}`)
  const separator = options.separator ?? '-'
  if (typeof separator !== 'string') throw new TypeError(`slugify: separator must be a string, got ${typeof separator}`)
  const keepMarks = options.keepMarks ?? 'non-latin'
  if (keepMarks !== 'none' && keepMarks !== 'non-latin') throw new TypeError(`slugify: keepMarks must be 'none' or 'non-latin', got ${String(keepMarks)}`)
  const { maxLength } = options
  if (maxLength !== undefined && (!Number.isInteger(maxLength) || maxLength < 1)) {
    throw new RangeError(`slugify: maxLength must be a positive integer, got ${String(maxLength)}`)
  }
  const hyphenated = keepMarks === 'none' ? slugNone(text) : slugNonLatin(text)
  return join(hyphenated.split('-').filter((word) => word !== ''), separator, maxLength)
}

const MS_PER_UNIT = new Map<string, number>([
  ['ms', 1],
  ['s', 1_000],
  ['sec', 1_000],
  ['secs', 1_000],
  ['second', 1_000],
  ['seconds', 1_000],
  ['m', 60_000],
  ['min', 60_000],
  ['mins', 60_000],
  ['minute', 60_000],
  ['minutes', 60_000],
  ['h', 3_600_000],
  ['hr', 3_600_000],
  ['hrs', 3_600_000],
  ['hour', 3_600_000],
  ['hours', 3_600_000],
  ['d', 86_400_000],
  ['day', 86_400_000],
  ['days', 86_400_000],
  ['w', 604_800_000],
  ['week', 604_800_000],
  ['weeks', 604_800_000],
])

const DURATION_SHAPE = /^\s*(?:\d+(?:\.\d+)?\s*[a-z]+\s*)+$/i
const DURATION_TERM = /(\d+(?:\.\d+)?)\s*([a-z]+)/gi

/**
 * Milliseconds from a number or a duration string. A number is taken as milliseconds. A string is one or more
 * `<amount><unit>` terms, and the terms add up: `500ms`, `5s`, `1.5h`, `2d`, `1w`, `1h30m`, `90 minutes`. Units are
 * case-insensitive. Also accepted is every string {@link formatDuration} outputs, such as `1.5 s`, `1 min 0 s` and
 * `2 h 5 min`. A bare number in a string (`500`) has no unit and is refused.
 *
 * Throws a `TypeError` for an input that is not a duration, and a `RangeError` for a negative, NaN or non-finite
 * value, or for a result above `Number.MAX_SAFE_INTEGER`. The message names the input.
 */
export function parseDuration(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0 || input > MAX_SAFE) {
      throw new RangeError(`parseDuration: ${String(input)} is not a duration from 0 to ${MAX_SAFE} milliseconds`)
    }
    return input
  }
  if (typeof input !== 'string') throw new TypeError(`parseDuration: expected a string or a number, got ${typeof input}`)
  if (/^\s*-/.test(input)) throw new RangeError(`parseDuration: "${input}" is negative; a duration cannot be negative`)
  if (!DURATION_SHAPE.test(input)) {
    throw new TypeError(`parseDuration: "${input}" is not a duration such as "500ms", "1.5 s" or "1h30m"`)
  }
  let total = 0
  for (const match of input.matchAll(DURATION_TERM)) {
    const unit = (match[2] ?? '').toLowerCase()
    const multiplier = MS_PER_UNIT.get(unit)
    if (multiplier === undefined) throw new TypeError(`parseDuration: "${input}" has the unknown unit "${match[2] ?? ''}"`)
    total += Number(match[1]) * multiplier
  }
  // Removes the float noise of decimal amounts (9.9 * 1000 is 9899.999999999998). Integers are kept exact, so
  // Number.MAX_SAFE_INTEGER survives; toPrecision(15) would round it.
  if (!Number.isInteger(total)) total = Number(total.toPrecision(15))
  if (total > MAX_SAFE) throw new RangeError(`parseDuration: "${input}" is longer than ${MAX_SAFE} milliseconds`)
  return total
}

// Decimal (kB = 1000) and binary (KiB = 1024) units, matching formatBytes' 'si' and default 'iec' standards.
const BYTE_UNITS = new Map<string, number>([
  ['b', 1],
  ['kb', 1_000],
  ['kib', 1_024],
  ['mb', 1_000_000],
  ['mib', 1_048_576],
  ['gb', 1_000_000_000],
  ['gib', 1_073_741_824],
  ['tb', 1_000_000_000_000],
  ['tib', 1_099_511_627_776],
])

const BYTE_SIZE = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i

/**
 * Bytes from a number or a size string. A number must be a whole number of bytes. A string is one amount and one unit:
 * `512b`, `10MB`, `1.5 KiB`, `2GB`. Units are case-insensitive. `B` or `b` is a byte; `KB`, `MB`, `GB` and `TB` are
 * powers of 1000, and `KiB`, `MiB`, `GiB` and `TiB` are powers of 1024. These are the labels {@link formatBytes}
 * outputs in its two standards. A unit-less string is refused, and a fraction of a byte is rounded to the nearest byte.
 *
 * Throws a `TypeError` for an input that is not a size, and a `RangeError` for a negative, NaN or non-finite value, or a
 * result above `Number.MAX_SAFE_INTEGER`. The message names the input.
 */
export function parseBytes(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isSafeInteger(input) || input < 0) throw new RangeError(`parseBytes: ${String(input)} is not a whole number of bytes from 0 to ${MAX_SAFE}`)
    return input
  }
  if (typeof input !== 'string') throw new TypeError(`parseBytes: expected a string or a number, got ${typeof input}`)
  if (/^\s*-/.test(input)) throw new RangeError(`parseBytes: "${input}" is negative; a size cannot be negative`)
  const match = BYTE_SIZE.exec(input)
  const multiplier = match === null ? undefined : BYTE_UNITS.get((match[2] ?? '').toLowerCase())
  if (match === null || multiplier === undefined) {
    throw new TypeError(`parseBytes: "${input}" is not a byte size such as "10MB", "1.5 KiB" or "512b"`)
  }
  const bytes = Math.round(Number(match[1]) * multiplier)
  if (bytes > MAX_SAFE) throw new RangeError(`parseBytes: "${input}" is larger than ${MAX_SAFE} bytes`)
  return bytes
}

/**
 * `value` held between `min` and `max`, both inclusive. Throws a `RangeError` when `min` is above `max` or any argument is
 * NaN, because such a range has no meaningful answer and silently returning a bound would hide the bug.
 */
export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value) || Number.isNaN(min) || Number.isNaN(max)) throw new RangeError(`clamp: arguments must not be NaN (value ${String(value)}, min ${String(min)}, max ${String(max)})`)
  if (min > max) throw new RangeError(`clamp: min ${min} is greater than max ${max}`)
  return Math.min(Math.max(value, min), max)
}

/** Options of {@link splitList}. */
export interface SplitListOptions {
  /** The separator between entries. Default `,`. */
  readonly separator?: string
  /** Lowercases every entry. Default `false`. */
  readonly lowercase?: boolean
}

/**
 * Splits a delimited list into trimmed, non-empty entries. `null` and `undefined` give `[]`. Entries are trimmed before the
 * empty check, so `' a , ,b '` gives `['a', 'b']`.
 */
export function splitList(value: string | null | undefined, { separator = ',', lowercase = false }: SplitListOptions = {}): string[] {
  if (value === null || value === undefined) return []
  const entries = value.split(separator).map((entry) => entry.trim()).filter((entry) => entry !== '')
  return lowercase ? entries.map((entry) => entry.toLowerCase()) : entries
}

/**
 * JSON text with object keys sorted at every depth, so equal values always produce equal text. Follows `JSON.stringify`:
 * `toJSON` is honoured, `undefined` is dropped from objects and becomes `null` in arrays, and a bigint throws a `TypeError`
 * unless `{ bigint: 'string' }` writes it as a string. A cyclic structure throws a `TypeError`.
 */
export function stableStringify(value: unknown, { bigint = 'throw' }: { readonly bigint?: 'throw' | 'string' } = {}): string | undefined {
  const ancestors = new Set<object>()
  const canonical = (input: unknown): unknown => {
    let current = input
    if (typeof current === 'object' && current !== null && typeof (current as { toJSON?: unknown }).toJSON === 'function') {
      current = (current as { toJSON(): unknown }).toJSON()
    }
    if (typeof current === 'bigint') {
      if (bigint === 'string') return current.toString()
      throw new TypeError('stableStringify: a bigint cannot be serialized; pass { bigint: \'string\' }')
    }
    if (typeof current !== 'object' || current === null) return current
    if (ancestors.has(current)) throw new TypeError('stableStringify: cannot serialize a circular structure')
    ancestors.add(current)
    let out: unknown
    if (Array.isArray(current)) {
      out = current.map((entry) => (entry === undefined ? null : canonical(entry)))
    } else {
      // Null prototype: an own `__proto__` key (from JSON.parse) is then stored as data, not swallowed by the setter.
      const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      for (const key of Object.keys(current).toSorted()) {
        const entry = canonical((current as Record<string, unknown>)[key])
        if (entry !== undefined) record[key] = entry
      }
      out = record
    }
    ancestors.delete(current)
    return out
  }
  return JSON.stringify(canonical(value))
}
