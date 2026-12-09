import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { safeJsonParse, safeJsonParseOr } from '../src/json.ts'

// The same reviver and copy as packages/http/src/body.ts (dropUnsafeKeys + toSafeValue). The fixtures below are
// copied from there because the http helper is not exported.
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
function dropUnsafeKeys(key: string, value: unknown): unknown {
  return UNSAFE_KEYS.has(key) ? undefined : value
}
function toSafeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toSafeValue)
  if (typeof value !== 'object' || value === null) return value
  const safe: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value)) {
    if (!UNSAFE_KEYS.has(key)) safe[key] = toSafeValue((value as Record<string, unknown>)[key])
  }
  return safe
}
const httpParse = (text: string): unknown => toSafeValue(JSON.parse(text, dropUnsafeKeys))

const fixtures = [
  '{"a":1,"b":"x","c":[1,{"d":null}]}',
  '{"__proto__":{"polluted":1},"ok":true}',
  '{"constructor":{"prototype":{"x":1}},"y":2}',
  '{"prototype":"p","nested":{"__proto__":{"z":1},"keep":[{"constructor":1,"k":2}]}}',
  '[{"__proto__":1},{"a":{"prototype":2}}]',
  '"plain string"',
  '42',
  'true',
  'null',
  '[]',
  '{}',
]

describe('json: safeJsonParse', () => {
  for (const text of fixtures) {
    it(`matches the http body parser on ${text}`, () => {
      assert.deepEqual(safeJsonParse(text), httpParse(text))
    })
  }

  it('drops __proto__, constructor and prototype at every depth, including inside arrays', () => {
    const value = safeJsonParse<Record<string, unknown>>('{"__proto__":1,"constructor":2,"prototype":3,"a":{"__proto__":4,"b":[{"constructor":5,"c":6}]}}')
    assert.deepEqual(Object.keys(value), ['a'])
    const a = value.a as Record<string, unknown>
    assert.deepEqual(Object.keys(a), ['b'])
    assert.deepEqual(Object.keys((a.b as Record<string, unknown>[])[0]!), ['c'])
  })

  it('does not pollute Object.prototype', () => {
    const value = safeJsonParse<Record<string, unknown>>('{"__proto__":{"polluted":1}}')
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.equal(Object.prototype.hasOwnProperty.call(value, '__proto__'), false)
    assert.equal(Object.getPrototypeOf(value), null)
  })

  it('returns null-prototype objects at every level', () => {
    const value = safeJsonParse<{ a: { b: object } }>('{"a":{"b":{}}}')
    assert.equal(Object.getPrototypeOf(value), null)
    assert.equal(Object.getPrototypeOf(value.a), null)
    assert.equal(Object.getPrototypeOf(value.a.b), null)
  })

  it('keeps the key "constructor" when it is a prototype-less value only at non-unsafe levels', () => {
    // A key that is not on the list survives; the list is exact, not a prefix match.
    assert.deepEqual({ ...safeJsonParse<object>('{"constructors":1,"protos":2}') }, { constructors: 1, protos: 2 })
  })

  it('a SyntaxError passes through unchanged (same identity as JSON.parse)', () => {
    let caught: unknown
    try {
      JSON.parse('{bad')
    } catch (error) {
      caught = error
    }
    let thrown: unknown
    try {
      safeJsonParse('{bad')
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown instanceof SyntaxError)
    assert.equal(thrown.constructor, (caught as object).constructor)
    assert.equal((thrown as Error).message, (caught as Error).message)
  })

  it('maxDepth: depth equal to the limit passes, one deeper throws EDEPTH', () => {
    assert.deepEqual(safeJsonParse('[[[1]]]', { maxDepth: 3 }), [[[1]]])
    assert.throws(
      () => safeJsonParse('[[[[1]]]]', { maxDepth: 3 }),
      (error: Error & { code?: string }) => error.code === 'EDEPTH',
    )
  })

  it('maxDepth counts objects as well as arrays', () => {
    assert.doesNotThrow(() => safeJsonParse('{"a":{"b":{}}}', { maxDepth: 3 }))
    assert.throws(() => safeJsonParse('{"a":{"b":{"c":{}}}}', { maxDepth: 3 }), { code: 'EDEPTH' })
  })

  it('scalars have depth 0, so maxDepth 0 accepts them and rejects containers', () => {
    assert.equal(safeJsonParse('5', { maxDepth: 0 }), 5)
    assert.throws(() => safeJsonParse('[]', { maxDepth: 0 }), { code: 'EDEPTH' })
  })

  it('an invalid maxDepth throws RangeError instead of silently disabling the limit', () => {
    for (const maxDepth of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      assert.throws(() => safeJsonParse('[[[[1]]]]', { maxDepth }), RangeError, String(maxDepth))
    }
  })

  it('without maxDepth there is no depth limit', () => {
    assert.doesNotThrow(() => safeJsonParse(`${'['.repeat(200)}${']'.repeat(200)}`))
  })
})

describe('json: safeJsonParseOr', () => {
  it('returns the parsed value when the text is valid', () => {
    assert.deepEqual({ ...safeJsonParseOr<object | null>('{"a":1}', null) }, { a: 1 })
  })

  it('returns the fallback for malformed text', () => {
    assert.equal(safeJsonParseOr('{bad', 'fallback'), 'fallback')
    assert.deepEqual(safeJsonParseOr('', []), [])
  })

  it('rethrows non-SyntaxError errors (EDEPTH)', () => {
    assert.throws(() => safeJsonParseOr('[[1]]', 'fallback', { maxDepth: 1 }), { code: 'EDEPTH' })
  })
})
