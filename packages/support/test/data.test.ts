import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLru, deepMerge, omit, parseBytes, parseDuration, pick, slugify, stableStringify } from '../src/data.ts'
import { compareVersions, parseVersion, satisfies } from '../src/semver.ts'
import { collapseWhitespace, pluralize, splitList, truncate, wrap } from '../src/string.ts'
import { hash, hashStream, hmac, randomString, randomToken, safeEqual, sha256, uuidv7 } from '../src/crypto.ts'
import { joinUrl, queryParams, redactUrl, withQuery } from '../src/url.ts'

test('createLru evicts the least recently used entry and expires by ttl', () => {
  let clock = 1_000
  const cache = createLru<string, number>({ max: 2, ttlMs: 100, now: () => clock })
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3)
  assert.equal(cache.has('b'), false, 'b was the coldest after a was read')
  assert.deepEqual(cache.keys(), ['a', 'c'])
  clock += 200
  assert.equal(cache.get('a'), undefined, 'the ttl expired')
  assert.equal(cache.size, 0)
})

test('createLru validates its options', () => {
  assert.throws(() => createLru({ max: 0 }), RangeError)
  assert.throws(() => createLru({ max: 1.5 }), RangeError)
  assert.throws(() => createLru({ max: 1, ttlMs: -1 }), RangeError)
})

test('pick and omit return a new object and never change the source', () => {
  const source = { a: 1, b: 2, c: 3 }
  assert.deepEqual(pick(source, ['a', 'c']), { a: 1, c: 3 })
  assert.deepEqual(omit(source, ['b']), { a: 1, c: 3 })
  assert.deepEqual(source, { a: 1, b: 2, c: 3 })
})

test('deepMerge skips prototype keys and never lets undefined overwrite', () => {
  const merged = deepMerge({ theme: 'light', nested: { a: 1 } }, JSON.parse('{"theme":"dark","__proto__":{"polluted":true},"nested":{"b":2},"missing":null}') as Record<string, unknown>)
  assert.equal(merged.theme, 'dark')
  assert.deepEqual(merged.nested, { a: 1, b: 2 })
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(deepMerge({ a: 1 }, { a: undefined }).a, 1)
})

test('slugify normalises accents and separators', () => {
  assert.equal(slugify('Café Ñandú'), 'cafe-nandu')
  assert.equal(slugify('Hello, World!'), 'hello-world')
  assert.equal(slugify('a__b', { separator: '_' }), 'a_b')
  assert.equal(slugify('abcdef', { maxLength: 3 }), 'abc')
})

test('parseDuration and parseBytes read the documented units', () => {
  assert.equal(parseDuration('90s'), 90_000)
  assert.equal(parseDuration('2h 30min'), 9_000_000)
  assert.equal(parseDuration('1d 4h'), 100_800_000)
  assert.equal(parseDuration('1500'), 1_500)
  assert.throws(() => parseDuration('3 lightyears'), RangeError)
  assert.equal(parseBytes('1.5 MB'), 1_500_000)
  assert.equal(parseBytes('2 GiB'), 2_147_483_648)
  assert.throws(() => parseBytes('12 cows'), RangeError)
})

test('stableStringify sorts keys at every depth and leaves arrays in order', () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}')
  assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }))
  assert.equal(stableStringify([3, 1, 2]), '[3,1,2]')
  assert.equal(stableStringify({ a: { y: 1, x: 2 } }), '{"a":{"x":2,"y":1}}')
})

test('semver parses, orders and satisfies a caret and a tilde range', () => {
  assert.equal(parseVersion('1.2.3-beta.1').prerelease.length, 2)
  assert.equal(compareVersions('1.2.3', '1.10.0'), -1)
  assert.equal(compareVersions('1.2.3-beta', '1.2.3'), -1)
  assert.equal(satisfies('1.2.9', '^1.2.3'), true)
  assert.equal(satisfies('2.0.0', '^1.2.3'), false)
  assert.equal(satisfies('0.2.9', '^0.2.3'), true)
  assert.equal(satisfies('0.3.0', '^0.2.3'), false)
  assert.equal(satisfies('1.2.9', '~1.2.3'), true)
  assert.equal(satisfies('1.3.0', '~1.2.3'), false)
  assert.equal(satisfies('1.1.0', '1.x'), true)
  assert.equal(satisfies('2.0.0', '1.x'), false)
  assert.equal(satisfies('3.1.0', '^1 || ^3'), true)
})

test('string helpers work on code points', () => {
  assert.equal(truncate('abcdef', 4), 'abc…')
  assert.equal(truncate('😀😀😀', 2), '😀…', 'an emoji is one code point')
  assert.deepEqual(splitList(' a, b,,c '), ['a', 'b', 'c'])
  assert.equal(collapseWhitespace(' a\n\t b '), 'a b')
  assert.equal(pluralize(1, 'file'), '1 file')
  assert.equal(pluralize(2, 'file'), '2 files')
  assert.deepEqual(wrap('one two three', 7), ['one two', 'three'])
})

test('crypto hashes, signs, compares in constant time and makes a monotonic uuidv7', () => {
  assert.equal(sha256('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  assert.equal(hash('sha256', 'hello', 'buffer').length, 32)
  assert.equal(safeEqual(hmac('sha256', 'k', 'payload'), hmac('sha256', 'k', 'payload')), true)
  assert.equal(safeEqual('a', 'b'), false)
  assert.equal(safeEqual('a', 'a-but-longer'), false)
  assert.equal(randomToken(16).length, 22, 'base64url of 16 bytes')
  assert.equal(randomString(8, '01').length, 8)
  assert.throws(() => randomToken(0), RangeError)
  const ids = Array.from({ length: 50 }, () => uuidv7())
  assert.deepEqual([...ids].sort(), ids, 'uuidv7 is monotonic within the process')
  assert.match(ids[0]!, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('hashStream hashes a web stream without buffering it whole', async () => {
  const stream = new Blob(['hello']).stream()
  assert.equal(await hashStream(stream), sha256('hello'))
})

test('url helpers join, rewrite and redact', () => {
  assert.equal(joinUrl('/api/v1', 'users'), '/api/v1/users')
  assert.deepEqual(queryParams('https://x.test/a?b=1&c=2'), { b: '1', c: '2' })
  assert.equal(withQuery('/a?b=1', { b: 2, c: null }), '/a?b=2')
  assert.equal(redactUrl('https://user:pass@x.test/a?token=abc&ok=1'), 'https://redacted@x.test/a?token=%5Bredacted%5D&ok=1')
})
