import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { clamp, createLru, deepMerge, omit, parseBytes, parseDuration, pick, slugify, splitList, stableStringify } from '../src/data.ts'

// Inline copies of the two slugify originals, so parity is checked against the code they replace.
// packages/orm/src/slug.ts
function ormSlugify(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
}
// packages/taggable/src/validate.ts
function taggableSlugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]+/g, '')
    .replaceAll(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replaceAll(/^-+|-+$/g, '')
    .normalize('NFC')
}

// Copies of packages/core/src/format.ts. Support tests do not import other packages, so the formats are fixtures here.
function formatScaled(value: number): string {
  const tenths = Number(value.toFixed(1))
  return tenths < 10 ? tenths.toFixed(1) : String(Math.round(value))
}
function formatBytesFixture(bytes: number, standard: 'iec' | 'si' = 'iec'): string {
  const IEC = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const SI = ['B', 'KB', 'MB', 'GB', 'TB']
  const step = standard === 'si' ? 1000 : 1024
  const units = standard === 'si' ? SI : IEC
  const negative = bytes < 0
  let value = Math.abs(bytes)
  let unit = 0
  while (unit < units.length - 1 && value >= (unit === 0 ? step : step - 0.5)) {
    value /= step
    unit++
  }
  if (unit === 0) {
    const rounded = Math.round(value)
    return `${negative && rounded > 0 ? '-' : ''}${rounded} B`
  }
  return `${negative ? '-' : ''}${formatScaled(value)} ${units[unit]}`
}
function formatDurationFixture(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${formatScaled(ms / 1000)} s`
  const total = Math.round(ms / 1000)
  if (total < 3600) return `${Math.floor(total / 60)} min ${total % 60} s`
  return `${Math.floor(total / 3600)} h ${Math.floor((total % 3600) / 60)} min`
}

describe('data: createLru', () => {
  it('evicts the least recent entry at capacity and reports reason capacity', () => {
    const evicted: [string, number, string][] = []
    const cache = createLru<string, number>({ max: 2, onEvict: (key, value, reason) => evicted.push([key, value, reason]) })
    cache.set('a', 1).set('b', 2).set('c', 3)
    assert.deepEqual(evicted, [['a', 1, 'capacity']])
    assert.deepEqual([...cache.keys()], ['c', 'b'])
    assert.equal(cache.size, 2)
  })

  it('get refreshes recency so another entry is evicted', () => {
    const cache = createLru<string, number>({ max: 2 })
    cache.set('a', 1).set('b', 2)
    assert.equal(cache.get('a'), 1)
    cache.set('c', 3)
    assert.equal(cache.has('b'), false)
    assert.deepEqual([...cache.keys()], ['c', 'a'])
  })

  it('peek does not refresh recency', () => {
    const cache = createLru<string, number>({ max: 2 })
    cache.set('a', 1).set('b', 2)
    assert.equal(cache.peek('a'), 1)
    cache.set('c', 3)
    assert.equal(cache.has('a'), false)
    assert.deepEqual([...cache.keys()], ['c', 'b'])
  })

  it('has does not refresh recency', () => {
    const cache = createLru<string, number>({ max: 2 })
    cache.set('a', 1).set('b', 2)
    assert.equal(cache.has('a'), true)
    cache.set('c', 3)
    assert.equal(cache.has('a'), false)
  })

  it('setting an existing key refreshes it without calling onEvict', () => {
    const evicted: string[] = []
    const cache = createLru<string, number>({ max: 2, onEvict: (key) => evicted.push(key) })
    cache.set('a', 1).set('b', 2).set('a', 10)
    assert.deepEqual(evicted, [])
    assert.deepEqual([...cache.entries()], [
      ['a', 10],
      ['b', 2],
    ])
    cache.set('c', 3)
    assert.deepEqual(evicted, ['b'])
  })

  it('expires entries with the injected clock and reports reason expired', () => {
    let clock = 0
    const evicted: [string, number, string][] = []
    const cache = createLru<string, number>({ max: 10, ttlMs: 100, now: () => clock, onEvict: (k, v, r) => evicted.push([k, v, r]) })
    cache.set('a', 1)
    clock = 99
    assert.equal(cache.get('a'), 1)
    clock = 100
    assert.equal(cache.get('a'), undefined)
    assert.deepEqual(evicted, [['a', 1, 'expired']])
    assert.equal(cache.size, 0)
  })

  it('applies a per-entry ttl over the default', () => {
    let clock = 0
    const cache = createLru<string, number>({ max: 10, ttlMs: 100, now: () => clock })
    cache.set('a', 1, { ttlMs: 1000 })
    cache.set('b', 2)
    clock = 500
    assert.equal(cache.has('a'), true)
    assert.equal(cache.has('b'), false)
    assert.deepEqual([...cache.keys()], ['a'])
  })

  it('size still counts an expired entry until it is read or pruned', () => {
    let clock = 0
    const cache = createLru<string, number>({ max: 10, ttlMs: 10, now: () => clock })
    cache.set('a', 1)
    clock = 20
    assert.equal(cache.size, 1)
    assert.equal(cache.has('a'), false)
    assert.equal(cache.size, 0)
  })

  it('reports reason deleted for delete and clear, and expired for an expired delete', () => {
    let clock = 0
    const evicted: [string, string][] = []
    const cache = createLru<string, number>({ max: 10, ttlMs: 10, now: () => clock, onEvict: (k, _v, r) => evicted.push([k, r]) })
    cache.set('a', 1).set('b', 2).set('c', 3)
    assert.equal(cache.delete('a'), true)
    assert.equal(cache.delete('missing'), false)
    clock = 20
    assert.equal(cache.delete('b'), false)
    cache.set('d', 4)
    cache.clear()
    assert.deepEqual(evicted, [
      ['a', 'deleted'],
      ['b', 'expired'],
      ['c', 'expired'],
      ['d', 'deleted'],
    ])
    assert.equal(cache.size, 0)
  })

  it('prune removes only expired entries and returns the count', () => {
    let clock = 0
    const cache = createLru<string, number>({ max: 10, now: () => clock })
    cache.set('a', 1, { ttlMs: 10 }).set('b', 2, { ttlMs: 1000 }).set('c', 3, { ttlMs: 10 })
    clock = 50
    assert.equal(cache.prune(), 2)
    assert.equal(cache.size, 1)
    assert.deepEqual([...cache.keys()], ['b'])
    assert.equal(cache.prune(), 0)
  })

  it('iterates most recent first, and a get moves the key to the front', () => {
    const cache = createLru<string, number>({ max: 10 })
    cache.set('a', 1).set('b', 2).set('c', 3)
    assert.deepEqual([...cache.keys()], ['c', 'b', 'a'])
    cache.get('a')
    assert.deepEqual([...cache.keys()], ['a', 'c', 'b'])
    assert.deepEqual([...cache.values()], [1, 3, 2])
    assert.deepEqual([...cache.entries()], [
      ['a', 1],
      ['c', 3],
      ['b', 2],
    ])
  })

  it('iterators skip expired entries', () => {
    let clock = 0
    const cache = createLru<string, number>({ max: 10, now: () => clock })
    cache.set('old', 1, { ttlMs: 5 }).set('new', 2)
    clock = 10
    assert.deepEqual([...cache.keys()], ['new'])
    assert.deepEqual([...cache.values()], [2])
    assert.deepEqual([...cache.entries()], [['new', 2]])
  })

  it('clear empties the cache', () => {
    const cache = createLru<string, number>({ max: 3 })
    cache.set('a', 1).set('b', 2)
    cache.clear()
    assert.equal(cache.size, 0)
    assert.equal(cache.get('a'), undefined)
  })

  it('stores falsy values and undefined-free keys faithfully', () => {
    const cache = createLru<string, number | null>({ max: 3 })
    cache.set('zero', 0).set('null', null)
    assert.equal(cache.get('zero'), 0)
    assert.equal(cache.has('null'), true)
    assert.equal(cache.get('null'), null)
  })

  it('rejects a max that is not a positive integer and a ttl that is not positive and finite', () => {
    assert.throws(() => createLru({ max: 0 }), RangeError)
    assert.throws(() => createLru({ max: 1.5 }), RangeError)
    assert.throws(() => createLru({ max: Number.NaN }), RangeError)
    assert.throws(() => createLru({ max: 1, ttlMs: 0 }), RangeError)
    assert.throws(() => createLru({ max: 1, ttlMs: Number.POSITIVE_INFINITY }), RangeError)
    assert.throws(() => createLru<string, number>({ max: 1 }).set('a', 1, { ttlMs: -5 }), RangeError)
  })
})

describe('data: deepMerge', () => {
  it('merges plain objects recursively and returns a new object', () => {
    const target = { a: { b: 1, c: 2 }, keep: true }
    const source = { a: { c: 3, d: 4 } }
    const before = structuredClone({ target, source })
    const result = deepMerge(target, source)
    assert.deepEqual(result, { a: { b: 1, c: 3, d: 4 }, keep: true })
    assert.notEqual(result, target)
    assert.notEqual(result.a, target.a)
    assert.deepEqual({ target, source }, before)
  })

  it('later sources win and any number of sources merge in order', () => {
    assert.deepEqual(deepMerge({ x: 1 }, { x: 2, y: 2 }, { y: 3, z: 3 }), { x: 2, y: 3, z: 3 })
    assert.deepEqual(deepMerge({ x: 1 }), { x: 1 })
  })

  it('replaces arrays instead of merging them', () => {
    assert.deepEqual(deepMerge({ list: [1, 2, 3] }, { list: [9] }), { list: [9] })
    assert.deepEqual(deepMerge({ list: { a: 1 } }, { list: [9] }), { list: [9] })
  })

  it('skips undefined in a source so it does not overwrite', () => {
    assert.deepEqual(deepMerge({ a: 1, b: { c: 2 } }, { a: undefined, b: { c: undefined } }), { a: 1, b: { c: 2 } })
    assert.deepEqual(deepMerge({}, { a: undefined }), { a: undefined })
  })

  it('replaces null and falsy values; only undefined is skipped', () => {
    assert.deepEqual(deepMerge({ a: 1, b: 'x' }, { a: null, b: '' }), { a: null, b: '' })
  })

  it('does not mutate any input', () => {
    const target = { nested: { list: [1] } }
    const source = { nested: { extra: { deep: true } } }
    const result: { nested: { list?: number[]; extra?: { deep: boolean } } } = deepMerge(target, source)
    assert.deepEqual(target, { nested: { list: [1] } })
    assert.deepEqual(source, { nested: { extra: { deep: true } } })
    const extra = result.nested.extra
    assert.ok(extra !== undefined)
    extra.deep = false
    assert.equal(source.nested.extra.deep, true)
  })

  it('blocks __proto__, constructor and prototype at the top level', () => {
    const payload = JSON.parse('{"__proto__":{"x":1},"constructor":{"prototype":{"y":2}},"prototype":{"z":3}}') as Record<string, unknown>
    const result = deepMerge({}, payload)
    assert.deepEqual(Object.keys(result), [])
    assert.equal(({} as Record<string, unknown>).x, undefined)
    assert.equal(({} as Record<string, unknown>).y, undefined)
    assert.equal(({} as Record<string, unknown>).z, undefined)
    assert.equal(Object.getPrototypeOf(result), Object.prototype)
  })

  it('blocks the three forbidden keys at every depth', () => {
    const payload = JSON.parse('{"a":{"b":{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"prototype":{"polluted":3},"ok":4}}}') as Record<string, unknown>
    const result = deepMerge({ a: { b: { keep: 1 } } }, payload)
    assert.deepEqual(result, { a: { b: { keep: 1, ok: 4 } } })
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false)
  })

  it('blocks pollution through a nested source merged into a nested target', () => {
    const target = JSON.parse('{"a":{"b":{}}}') as Record<string, unknown>
    const source = JSON.parse('{"a":{"b":{"__proto__":{"x":1}}}}') as Record<string, unknown>
    deepMerge(target, source)
    assert.equal(({} as Record<string, unknown>).x, undefined)
  })

  it('replaces class instances, Dates and Maps instead of merging into them', () => {
    class Point {
      readonly x: number
      readonly y: number
      constructor(x: number, y: number) {
        this.x = x
        this.y = y
      }
    }
    const point = new Point(1, 2)
    const date = new Date(0)
    const map = new Map([['k', 1]])
    const replaced = deepMerge({ p: { x: 9, z: 9 } }, { p: point })
    assert.equal(replaced.p, point)
    assert.equal(replaced.p instanceof Point, true)

    const plainOverInstance = deepMerge({ p: point }, { p: { x: 5 } })
    assert.deepEqual(plainOverInstance.p, { x: 5 })
    assert.equal(plainOverInstance.p instanceof Point, false)

    assert.equal(deepMerge({ d: { a: 1 } }, { d: date }).d, date)
    assert.equal(deepMerge({ m: { a: 1 } }, { m: map }).m, map)
  })

  it('rejects a circular source and a non-plain target or source', () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    assert.throws(() => deepMerge({}, cyclic), TypeError)
    assert.throws(() => deepMerge(new Date(0) as unknown as object, {}), TypeError)
    assert.throws(() => deepMerge({}, new Date(0)), TypeError)
  })
})

describe('data: pick and omit', () => {
  it('pick returns a new object with only the listed keys that exist', () => {
    const source: { a: number; b: number; c?: number } = { a: 1, b: 2 }
    const picked = pick(source, ['a', 'c'])
    assert.deepEqual(picked, { a: 1 })
    assert.notEqual(picked, source)
    assert.deepEqual(source, { a: 1, b: 2 })
  })

  it('pick ignores inherited properties', () => {
    const source = Object.create({ inherited: 1 }) as { inherited?: number; own: number }
    source.own = 2
    assert.deepEqual(pick(source, ['inherited', 'own']), { own: 2 })
  })

  it('omit returns a new object without the listed keys', () => {
    const source = { a: 1, b: 2, c: 3 }
    assert.deepEqual(omit(source, ['b']), { a: 1, c: 3 })
    assert.deepEqual(source, { a: 1, b: 2, c: 3 })
  })

  it('omit keeps own enumerable symbol keys and ignores inherited ones', () => {
    const symbol = Symbol('s')
    const source: Record<string | symbol, unknown> = { a: 1, [symbol]: 2 }
    const result = omit(source, ['a'])
    assert.equal(result[symbol], 2)
    assert.equal('a' in result, false)
    const inherited = Object.create({ hidden: 1 }) as Record<string, unknown>
    inherited.own = 3
    assert.deepEqual(omit(inherited, []), { own: 3 })
  })

  it('pick and omit handle a key named __proto__ as data, not as a prototype', () => {
    const source = JSON.parse('{"__proto__":1,"a":2}') as Record<string, unknown>
    const picked = pick(source, ['a'])
    assert.deepEqual(picked, { a: 2 })
    const omitted = omit(source, ['a'])
    assert.equal(Object.getPrototypeOf(omitted), Object.prototype)
    assert.equal(Object.getOwnPropertyDescriptor(omitted, '__proto__')?.value, 1)
  })
})

describe('data: slugify', () => {
  // [name, input, orm (keepMarks none), taggable (keepMarks non-latin)]
  const fixtures: [string, string][] = [
    ['Latin with accents', 'Café Ñandú'],
    ['Crème Brûlée with punctuation', 'Crème Brûlée!'],
    ['German sharp s', 'Straße München'],
    ['Turkish dotted capital I', 'İstanbul'],
    ['Vietnamese tones', 'Tiếng Việt'],
    ['Vietnamese d with stroke', 'Đà Nẵng'],
    ['Japanese with dakuten', 'がっこう'],
    ['Japanese kanji and katakana', '日本語 ノート'],
    ['Hindi with vowel signs and virama', '\u0939\u093f\u0928\u094d\u0926\u0940'],
    ['emoji between words', '🚀 Launch 🔥 now'],
    ['punctuation runs and edges', '--Hello,,, world!!--'],
    ['only separators', '  !!! ---  '],
    ['empty string', ''],
    ['digits and letters', 'Room 101 B2'],
  ]

  for (const [name, input] of fixtures) {
    it(`matches orm for keepMarks none and taggable for keepMarks non-latin: ${name}`, () => {
      assert.equal(slugify(input, { keepMarks: 'none' }), ormSlugify(input))
      assert.equal(slugify(input, { keepMarks: 'non-latin' }), taggableSlugify(input))
    })
  }

  it('the default is keepMarks non-latin, which matches taggable on every fixture', () => {
    for (const [, input] of fixtures) assert.equal(slugify(input), taggableSlugify(input))
  })

  it('both modes agree on Latin text, where every accent is in U+0300 to U+036F', () => {
    for (const input of ['Café Ñandú', 'Crème Brûlée!', 'Straße München', 'Tiếng Việt']) {
      assert.equal(slugify(input, { keepMarks: 'none' }), slugify(input, { keepMarks: 'non-latin' }))
    }
  })

  it('the modes differ on Japanese voicing and Hindi vowel signs', () => {
    assert.equal(slugify('がっこう'), 'がっこう')
    assert.equal(slugify('がっこう', { keepMarks: 'none' }), 'かっこう')
    assert.equal(slugify('\u0939\u093f\u0928\u094d\u0926\u0940'), '\u0939\u093f\u0928\u094d\u0926\u0940')
    assert.equal(slugify('\u0939\u093f\u0928\u094d\u0926\u0940', { keepMarks: 'none' }), '\u0939\u0928\u0926')
  })

  it('literal results for the Latin and CJK rows', () => {
    assert.equal(slugify('Café Ñandú'), 'cafe-nandu')
    assert.equal(slugify('Straße München'), 'straße-munchen')
    assert.equal(slugify('İstanbul'), 'istanbul')
    assert.equal(slugify('日本語 ノート'), '日本語-ノート')
    assert.equal(slugify('🚀 Launch 🔥 now'), 'launch-now')
    assert.equal(slugify('--Hello,,, world!!--'), 'hello-world')
    assert.equal(slugify(''), '')
    assert.equal(slugify('  !!! ---  '), '')
  })

  it('separator replaces the default dash between words', () => {
    assert.equal(slugify('Hello World', { separator: '_' }), 'hello_world')
    assert.equal(slugify('Hello World', { separator: '' }), 'helloworld')
    assert.equal(slugify('Hello World', { separator: '_', keepMarks: 'none' }), 'hello_world')
  })

  it('maxLength cuts at a word boundary and never leaves a trailing separator', () => {
    assert.equal(slugify('one two three', { maxLength: 13 }), 'one-two-three')
    assert.equal(slugify('one two three', { maxLength: 9 }), 'one-two')
    assert.equal(slugify('one two three', { maxLength: 7 }), 'one-two')
    assert.equal(slugify('one two three', { maxLength: 6 }), 'one')
    assert.equal(slugify('one two three', { maxLength: 5 }), 'one')
    assert.equal(slugify('one two three', { maxLength: 9, separator: '_' }), 'one_two')
    assert.equal(slugify('a-b', { maxLength: 2 }), 'a')
  })

  it('maxLength cuts inside a first word that is longer than the limit', () => {
    assert.equal(slugify('internationalization', { maxLength: 5 }), 'inter')
    assert.equal(slugify('internationalization', { maxLength: 5 }).endsWith('-'), false)
  })

  it('maxLength counts code points, and a fitting slug is unchanged', () => {
    assert.equal(slugify('日本語 ノート', { maxLength: 4 }), '日本語')
    assert.equal(slugify('abc', { maxLength: 10 }), 'abc')
  })

  it('rejects a non-string text, a bad keepMarks and a bad maxLength', () => {
    assert.throws(() => slugify(42 as unknown as string), TypeError)
    assert.throws(() => slugify('x', { keepMarks: 'all' as unknown as 'none' }), TypeError)
    assert.throws(() => slugify('x', { maxLength: 0 }), RangeError)
    assert.throws(() => slugify('x', { maxLength: 1.5 }), RangeError)
    assert.throws(() => slugify('x', { separator: 1 as unknown as string }), TypeError)
  })
})

describe('data: parseDuration', () => {
  it('reads a number as milliseconds', () => {
    assert.equal(parseDuration(0), 0)
    assert.equal(parseDuration(1500), 1500)
    assert.equal(parseDuration(1.5), 1.5)
  })

  it('reads the documented unit strings', () => {
    const cases: [string, number][] = [
      ['500ms', 500],
      ['5s', 5_000],
      ['1.5h', 5_400_000],
      ['2d', 172_800_000],
      ['1w', 604_800_000],
      ['1h30m', 5_400_000],
      ['90 minutes', 5_400_000],
      ['5 M', 300_000],
      ['1H', 3_600_000],
      ['2 days', 172_800_000],
      ['1 sec', 1_000],
      ['  10 s  ', 10_000],
    ]
    for (const [input, expected] of cases) assert.equal(parseDuration(input), expected, input)
  })

  it('reads every string formatDuration outputs', () => {
    assert.equal(parseDuration('0 ms'), 0)
    assert.equal(parseDuration('999 ms'), 999)
    assert.equal(parseDuration('1.5 s'), 1_500)
    assert.equal(parseDuration('10 s'), 10_000)
    assert.equal(parseDuration('1 min 0 s'), 60_000)
    assert.equal(parseDuration('59 min 59 s'), 3_599_000)
    assert.equal(parseDuration('1 h 0 min'), 3_600_000)
    assert.equal(parseDuration('2 h 5 min'), 7_500_000)
  })

  it('round-trips the values formatDuration produces, to its displayed precision', () => {
    // formatDuration rounds up across two boundaries: 59.5 s to 60 s, and 999.5 ms to 1000 ms. Its "60 s" and
    // "1000 ms" are the same durations as "1 min 0 s" and "1.0 s", so those outputs are checked separately.
    const skipped = new Set(['60 s', '1000 ms'])
    const samples: number[] = [0, 1, 499, 999, 1_000, 1_049, 1_500, 9_949, 9_950, 10_000, 59_000, 59_400, 60_000, 61_000, 3_599_400, 3_600_000, 5_400_000, 86_399_000, 86_400_000 * 365]
    for (let ms = 0; ms < 20_000_000; ms += 4_321) samples.push(ms)
    for (const ms of samples) {
      const text = formatDurationFixture(ms)
      if (skipped.has(text)) continue
      const parsed = parseDuration(text)
      assert.equal(formatDurationFixture(parsed), text, `${ms} formats as "${text}"`)
      // formatDuration drops precision as durations grow: ms are exact, seconds keep one decimal below 10 s and whole
      // seconds from 10 s, minutes keep whole seconds, and hours show whole minutes (up to 59 s lost).
      const tolerance = ms < 1000 ? 0.5 : ms < 10_000 ? 50 : ms < 60_000 ? 500 : ms < 3_600_000 ? 500 : 60_000
      assert.ok(Math.abs(parsed - ms) <= tolerance, `${ms} parses back within ${tolerance} ms, got ${parsed}`)
    }
  })

  it('round-trips the formatDuration boundary strings to the same duration', () => {
    assert.equal(parseDuration('60 s'), 60_000)
    assert.equal(formatDurationFixture(parseDuration('60 s')), '1 min 0 s')
    assert.equal(parseDuration('1000 ms'), 1_000)
    assert.equal(formatDurationFixture(parseDuration('1000 ms')), '1.0 s')
  })

  it('reads the largest safe value and refuses one above it', () => {
    assert.equal(parseDuration(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER)
    assert.equal(parseDuration(`${Number.MAX_SAFE_INTEGER}ms`), Number.MAX_SAFE_INTEGER)
    assert.throws(() => parseDuration(`${Number.MAX_SAFE_INTEGER}ms + 1`), TypeError)
    assert.throws(() => parseDuration(Number.MAX_SAFE_INTEGER + 2), RangeError)
    assert.throws(() => parseDuration('9999999999999999 d'), RangeError)
  })

  it('refuses negative, non-finite and garbage input, naming the input', () => {
    assert.throws(() => parseDuration(-1), RangeError)
    assert.throws(() => parseDuration(Number.NaN), RangeError)
    assert.throws(() => parseDuration(Number.POSITIVE_INFINITY), RangeError)
    assert.throws(() => parseDuration('-5s'), (error: unknown) => error instanceof RangeError && error.message.includes('"-5s"'))
    assert.throws(() => parseDuration('5 parsecs'), (error: unknown) => error instanceof TypeError && error.message.includes('"5 parsecs"'))
    assert.throws(() => parseDuration('soon'), (error: unknown) => error instanceof TypeError && error.message.includes('"soon"'))
    assert.throws(() => parseDuration(''), TypeError)
    assert.throws(() => parseDuration('5'), TypeError)
    assert.throws(() => parseDuration('1.5 KiB'), TypeError)
    assert.throws(() => parseDuration(null as unknown as string), TypeError)
  })
})

describe('data: parseBytes', () => {
  it('reads a number as a whole number of bytes', () => {
    assert.equal(parseBytes(0), 0)
    assert.equal(parseBytes(1024), 1024)
    assert.equal(parseBytes(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER)
  })

  it('reads decimal (kB = 1000) and binary (KiB = 1024) units', () => {
    const cases: [string, number][] = [
      ['512b', 512],
      ['512 B', 512],
      ['0 B', 0],
      ['1KB', 1_000],
      ['1 kB', 1_000],
      ['10MB', 10_000_000],
      ['2GB', 2_000_000_000],
      ['1TB', 1_000_000_000_000],
      ['1 KiB', 1_024],
      ['1.5 KiB', 1_536],
      ['1.0 MiB', 1_048_576],
      ['10 MiB', 10_485_760],
      ['2 GiB', 2_147_483_648],
      ['1 TiB', 1_099_511_627_776],
      ['1.5 kib', 1_536],
    ]
    for (const [input, expected] of cases) assert.equal(parseBytes(input), expected, input)
  })

  it('rounds a fraction of a byte to the nearest byte', () => {
    assert.equal(parseBytes('1.5 B'), 2)
    assert.equal(parseBytes('0.4 B'), 0)
  })

  it('round-trips every value formatBytes produces, in both standards', () => {
    const samples: number[] = [0, 1, 512, 999, 1_000, 1_023, 1_024, 1_536, 9_999, 10_240, 999_999, 1_000_000, 1_048_575, 1_048_576, 10_485_760, 5_368_709_120, 1_000_000_000_000]
    for (let bytes = 1; bytes < 2 ** 53; bytes = Math.floor(bytes * 1.7) + 3) samples.push(bytes)
    for (const standard of ['iec', 'si'] as const) {
      for (const bytes of samples) {
        const text = formatBytesFixture(bytes, standard)
        assert.equal(formatBytesFixture(parseBytes(text), standard), text, `${bytes} as ${standard} is "${text}"`)
      }
    }
  })

  it('reads the formatBytes output of an exact-value sample back to that value', () => {
    assert.equal(parseBytes(formatBytesFixture(1_536)), 1_536)
    assert.equal(parseBytes(formatBytesFixture(10_485_760)), 10_485_760)
    assert.equal(parseBytes(formatBytesFixture(1_000_000, 'si')), 1_000_000)
  })

  it('refuses negative, non-finite and garbage input, naming the input', () => {
    assert.throws(() => parseBytes(-1), RangeError)
    assert.throws(() => parseBytes(1.5), RangeError)
    assert.throws(() => parseBytes(Number.NaN), RangeError)
    assert.throws(() => parseBytes(Number.POSITIVE_INFINITY), RangeError)
    assert.throws(() => parseBytes('-1 KB'), (error: unknown) => error instanceof RangeError && error.message.includes('"-1 KB"'))
    assert.throws(() => parseBytes('10 XB'), (error: unknown) => error instanceof TypeError && error.message.includes('"10 XB"'))
    assert.throws(() => parseBytes('10'), TypeError)
    assert.throws(() => parseBytes('B'), TypeError)
    assert.throws(() => parseBytes('1e3 KB'), TypeError)
    assert.throws(() => parseBytes('abc'), TypeError)
    assert.throws(() => parseBytes(''), TypeError)
  })

  it('refuses a size above the safe integer range', () => {
    assert.throws(() => parseBytes('9999999 TB'), RangeError)
    assert.throws(() => parseBytes(Number.MAX_SAFE_INTEGER + 1), RangeError)
  })
})

describe('data: clamp', () => {
  it('keeps a value inside the range and pins it at the bounds', () => {
    assert.equal(clamp(5, 1, 10), 5)
    assert.equal(clamp(0, 1, 10), 1)
    assert.equal(clamp(11, 1, 10), 10)
    assert.equal(clamp(1, 1, 1), 1)
  })

  it('accepts infinite bounds', () => {
    assert.equal(clamp(7, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY), 7)
  })

  it('throws a RangeError when min is above max or any argument is NaN', () => {
    assert.throws(() => clamp(5, 10, 1), RangeError)
    assert.throws(() => clamp(Number.NaN, 1, 10), RangeError)
    assert.throws(() => clamp(5, Number.NaN, 10), RangeError)
    assert.throws(() => clamp(5, 1, Number.NaN), RangeError)
  })
})

describe('data: splitList', () => {
  it('splits on a comma by default, trims, and drops empty entries', () => {
    assert.deepEqual(splitList(' a , ,b ,, c '), ['a', 'b', 'c'])
    assert.deepEqual(splitList(''), [])
    assert.deepEqual(splitList(' , '), [])
  })

  it('gives an empty list for null and undefined', () => {
    assert.deepEqual(splitList(null), [])
    assert.deepEqual(splitList(undefined), [])
  })

  it('takes another separator and can lowercase', () => {
    assert.deepEqual(splitList('queue one; QUEUE two', { separator: ';', lowercase: true }), ['queue one', 'queue two'])
  })
})

describe('data: stableStringify', () => {
  it('sorts object keys at every depth, so key order never changes the text', () => {
    assert.equal(stableStringify({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] } }), '{"a":{"c":[{"y":2,"z":1}],"d":2},"b":1}')
    assert.equal(stableStringify({ a: 1, b: 2 }), stableStringify({ b: 2, a: 1 }))
  })

  it('keeps an own __proto__ key, as JSON.stringify does, without touching any prototype', () => {
    const parsed: unknown = JSON.parse('{"b":1,"__proto__":{"x":1}}')
    assert.equal(stableStringify(parsed), '{"__proto__":{"x":1},"b":1}')
    assert.equal(({} as Record<string, unknown>)['x'], undefined)
  })

  it('honours toJSON', () => {
    assert.equal(stableStringify({ when: { toJSON: () => 'now' } }), '{"when":"now"}')
  })

  it('drops undefined from objects and writes it as null in arrays, as JSON.stringify does', () => {
    assert.equal(stableStringify({ a: undefined, b: [undefined, 1] }), '{"b":[null,1]}')
    assert.equal(stableStringify(undefined), undefined)
  })

  it('throws a TypeError for a bigint unless asked to write it as a string', () => {
    assert.throws(() => stableStringify({ n: 1n }), TypeError)
    assert.equal(stableStringify({ n: 12n }, { bigint: 'string' }), '{"n":"12"}')
  })

  it('throws a TypeError for a circular structure', () => {
    const cycle: Record<string, unknown> = { a: 1 }
    cycle.self = cycle
    assert.throws(() => stableStringify(cycle), TypeError)
  })

  it('serialises a shared, non-circular reference in full each time', () => {
    const shared = { x: 1 }
    assert.equal(stableStringify({ p: shared, q: shared }), '{"p":{"x":1},"q":{"x":1}}')
  })
})
