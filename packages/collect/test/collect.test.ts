import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import {
  chunkBy,
  eachCons,
  extract,
  firstOrFail,
  fromPairs,
  head,
  keyBy,
  paginate,
  pluck,
  rotate,
  sectionBy,
  sliceBefore,
  tail,
  toPairs,
  transpose,
} from '../src/index.ts'

describe('chunkBy', () => {
  it('groups consecutive equal keys', () => {
    assert.deepEqual(chunkBy([1, 1, 2, 2, 2, 1], (n) => n), [[1, 1], [2, 2, 2], [1]])
  })
  it('returns [] for empty input', () => {
    assert.deepEqual(chunkBy([], (n: number) => n), [])
  })
  it('does not mutate the input', () => {
    const input = [1, 2]
    chunkBy(input, (n) => n)
    assert.deepEqual(input, [1, 2])
  })
})

describe('sliceBefore', () => {
  it('starts a new chunk before each match', () => {
    assert.deepEqual(sliceBefore([1, 2, 3, 4], (n) => n % 2 === 0), [[1], [2, 3], [4]])
  })
  it('returns [] for empty input', () => {
    assert.deepEqual(sliceBefore([], () => true), [])
  })
  it('keeps a leading match in the first chunk', () => {
    assert.deepEqual(sliceBefore([2, 3], (n) => n === 2), [[2, 3]])
  })
})

describe('eachCons', () => {
  it('returns sliding windows', () => {
    assert.deepEqual(eachCons([1, 2, 3], 2), [[1, 2], [2, 3]])
  })
  it('returns [] when size is larger than input', () => {
    assert.deepEqual(eachCons([1], 3), [])
  })
  it('returns [] for empty input', () => {
    assert.deepEqual(eachCons([], 1), [])
  })
  it('throws TypeError for an invalid size', () => {
    assert.throws(() => eachCons([1], 0), TypeError)
    assert.throws(() => eachCons([1], 1.5), TypeError)
  })
})

describe('keyBy', () => {
  it('indexes by property name', () => {
    const map = keyBy([{ id: 1 }, { id: 2 }], 'id')
    assert.equal(map.get(2)?.id, 2)
  })
  it('indexes by function and lets later items win', () => {
    const map = keyBy(['ab', 'ac', 'b'], (s) => s[0])
    assert.equal(map.get('a'), 'ac')
    assert.equal(map.size, 2)
  })
  it('returns an empty Map for empty input', () => {
    assert.equal(keyBy([], 'id').size, 0)
  })
})

describe('pluck', () => {
  it('returns one property from each item', () => {
    assert.deepEqual(pluck([{ id: 1 }, { id: 2 }], 'id'), [1, 2])
  })
  it('returns [] for empty input', () => {
    assert.deepEqual(pluck([], 'id'), [])
  })
})

describe('transpose', () => {
  it('transposes a matrix', () => {
    assert.deepEqual(transpose([[1, 2], [3, 4]]), [[1, 3], [2, 4]])
  })
  it('returns [] for no rows', () => {
    assert.deepEqual(transpose([]), [])
  })
  it('throws TypeError on ragged rows', () => {
    assert.throws(() => transpose([[1, 2], [3]]), TypeError)
  })
  it('accepts readonly rows', () => {
    const rows: readonly (readonly number[])[] = [[1], [2]]
    assert.deepEqual(transpose(rows), [[1, 2]])
  })
})

describe('paginate', () => {
  it('returns a 1-based page with metadata', () => {
    assert.deepEqual(paginate(['a', 'b', 'c'], 2, 2), { data: ['c'], page: 2, perPage: 2, total: 3, lastPage: 2 })
  })
  it('returns empty data past the last page', () => {
    assert.deepEqual(paginate([1], 5, 2).data, [])
  })
  it('handles empty input', () => {
    assert.deepEqual(paginate([], 1, 10), { data: [], page: 1, perPage: 10, total: 0, lastPage: 0 })
  })
  it('throws TypeError for non-positive or non-integer values', () => {
    assert.throws(() => paginate([1], 0, 1), TypeError)
    assert.throws(() => paginate([1], 1, 0), TypeError)
    assert.throws(() => paginate([1], 1.5, 1), TypeError)
  })
})

describe('extract', () => {
  it('returns the values as a tuple in key order', () => {
    assert.deepEqual(extract({ a: 1, b: 'x' }, 'b', 'a'), ['x', 1])
  })
  it('returns [] when no keys are given', () => {
    assert.deepEqual(extract({ a: 1 }), [])
  })
  it('types the result as a tuple (compile-time check)', () => {
    const [a, b]: [number, string] = extract({ a: 1, b: 'x' }, 'a', 'b')
    assert.equal(a, 1)
    assert.equal(b, 'x')
    // @ts-expect-error the tuple order is [number, string], so this must not compile
    const wrong: [string, number] = extract({ a: 1, b: 'x' }, 'a', 'b')
    assert.deepEqual(wrong, [1, 'x'])
  })
})

describe('firstOrFail', () => {
  it('returns the first matching item', () => {
    assert.equal(firstOrFail([1, 2, 3], (n) => n > 1), 2)
  })
  it('returns the first item when no predicate is given', () => {
    assert.equal(firstOrFail(['x', 'y']), 'x')
  })
  it('throws FCT_E073 when nothing matches', () => {
    assert.throws(() => firstOrFail([1], (n) => n > 5), (error) => error instanceof FactoriaError && error.code === 'FCT_E073')
  })
  it('throws FCT_E073 for empty input', () => {
    assert.throws(() => firstOrFail([]), FactoriaError)
  })
})

describe('toPairs and fromPairs', () => {
  it('converts an object to pairs and back', () => {
    const pairs = toPairs({ a: 1, b: 2 })
    assert.deepEqual(pairs, [['a', 1], ['b', 2]])
    assert.deepEqual(fromPairs(pairs), { a: 1, b: 2 })
  })
  it('returns [] and {} for empty input', () => {
    assert.deepEqual(toPairs({}), [])
    assert.deepEqual(fromPairs([]), {})
  })
})

describe('rotate', () => {
  it('moves items from the front to the back', () => {
    assert.deepEqual(rotate([1, 2, 3], 1), [2, 3, 1])
  })
  it('rotates backwards for negative n and wraps around', () => {
    assert.deepEqual(rotate([1, 2, 3], -1), [3, 1, 2])
    assert.deepEqual(rotate([1, 2, 3], 4), [2, 3, 1])
  })
  it('returns [] for empty input', () => {
    assert.deepEqual(rotate([], 2), [])
  })
  it('throws TypeError for a non-integer n', () => {
    assert.throws(() => rotate([1], 0.5), TypeError)
  })
})

describe('sectionBy', () => {
  it('groups by key in first-seen order, keeping item order', () => {
    assert.deepEqual(sectionBy([1, 2, 3], (n) => n % 2), [[1, [1, 3]], [0, [2]]])
  })
  it('returns [] for empty input', () => {
    assert.deepEqual(sectionBy([], (n: number) => n), [])
  })
})

describe('head and tail', () => {
  it('head returns the first item or undefined', () => {
    assert.equal(head([1, 2]), 1)
    assert.equal(head([]), undefined)
  })
  it('tail returns everything after the first item', () => {
    assert.deepEqual(tail([1, 2, 3]), [2, 3])
    assert.deepEqual(tail([1]), [])
    assert.deepEqual(tail([]), [])
  })
})
