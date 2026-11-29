# @factoria-js/collect

- **Version**: `1.0.1`
- **Directory**: `packages/collect`
- **Description**: Factoria collect: pure array and iterable helpers (chunkBy, eachCons, keyBy, paginate, sectionBy, …) inspired by spatie/laravel-collection-macros

## README

# @factoria-js/collect

Pure helper functions for arrays and iterables. Each function takes a readonly array or any `Iterable`,
returns a new value, and never mutates its input. Nothing is added to `Array.prototype` and there is no
Collection class.

No runtime dependencies, except `@factoria-js/core` for the `FCT_E073` error in `firstOrFail()`.

```ts
import { chunkBy, keyBy, paginate } from '@factoria-js/collect'

const runs = chunkBy([1, 1, 2, 2, 2, 1], (n) => n) // [[1, 1], [2, 2, 2], [1]]
const users = keyBy([{ id: 7, name: 'Ana' }], 'id') // Map { 7 => { id: 7, name: 'Ana' } }
const page = paginate(['a', 'b', 'c'], 2, 2) // { data: ['c'], page: 2, perPage: 2, total: 3, lastPage: 2 }
```

## Functions

| Function                          | Returns                              | Purpose                                                         |
| --------------------------------- | ------------------------------------ | --------------------------------------------------------------- |
| `chunkBy(items, key)`             | `T[][]`                              | Consecutive groups while `key` stays the same.                  |
| `sliceBefore(items, predicate)`   | `T[][]`                              | Starts a new chunk before each matching item.                   |
| `eachCons(items, size)`           | `T[][]`                              | Sliding windows of `size` items.                                |
| `keyBy(items, key)`               | `Map<K, T>`                          | Index by a property name or a function.                         |
| `pluck(items, key)`               | `T[K][]`                             | One property from every item.                                   |
| `transpose(rows)`                 | `T[][]`                              | Matrix transpose; ragged rows throw `TypeError`.                |
| `paginate(items, page, perPage)`  | `{ data, page, perPage, total, lastPage }` | 1-based page of items.                                    |
| `extract(obj, ...keys)`           | tuple of values                      | Values of the given keys, in order.                             |
| `firstOrFail(items, predicate?)`  | `T`                                  | First match; throws `FCT_E073` when there is none.              |
| `toPairs(obj)`                    | `[key, value][]`                     | Entries of an object, typed.                                    |
| `fromPairs(pairs)`                | object                               | Object from `[key, value]` pairs.                               |
| `rotate(items, n)`                | `T[]`                                | Moves `n` items from the front to the back.                     |
| `sectionBy(items, keyFn)`         | `[K, T[]][]`                         | Groups by key, keys in first-seen order.                        |
| `head(items)`                     | `T \| undefined`                     | First item.                                                     |
| `tail(items)`                     | `T[]`                                | Every item after the first.                                     |

Invalid sizes, pages and counts (not positive integers, or a non-integer `n`) throw a `TypeError`.

## Credit

The idea of these helpers comes from [spatie/laravel-collection-macros](https://github.com/spatie/laravel-collection-macros),
a PHP package by Spatie. This is a separate implementation in TypeScript, with no code copied from it.
Licensed under the MIT licence of the Factoria framework.

## Public entry point

`packages/collect/src/index.ts`

```ts
import { FactoriaError } from '@factoria-js/core'

/** A page of items returned by `paginate()`. */
export type Page<T> = {
  data: T[]
  page: number
  perPage: number
  total: number
  lastPage: number
}

/** The `[key, value]` pairs `toPairs()` produces for an object `T`. */
export type Pairs<T extends object> = { [K in keyof T]-?: [K, T[K]] }[keyof T][]

/** Throws a `TypeError` unless `value` is an integer greater than or equal to `min`. */
function assertInteger(value: number, name: string, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new TypeError(`${name} must be an integer >= ${min}, got ${value}`)
  }
}

/** Groups consecutive items whose `key` result is the same (`===`). `chunkBy([1, 1, 2, 1], x => x)` → `[[1, 1], [2], [1]]`. */
export function chunkBy<T, K>(items: Iterable<T>, key: (item: T, index: number) => K): T[][] {
  const chunks: T[][] = []
  let previous: K | undefined
  let index = 0
  for (const item of items) {
    const current = key(item, index)
    if (index === 0 || current !== previous) {
      chunks.push([])
    }
    chunks[chunks.length - 1]!.push(item)
    previous = current
    index++
  }
  return chunks
}

/** Starts a new chunk before every item matching `predicate`. `sliceBefore([1, 2, 3, 4], x => x % 2 === 0)` → `[[1], [2, 3], [4]]`. */
export function sliceBefore<T>(items: Iterable<T>, predicate: (item: T, index: number) => boolean): T[][] {
  const chunks: T[][] = []
  let index = 0
  for (const item of items) {
    if (chunks.length === 0 || predicate(item, index)) {
      chunks.push([])
    }
    chunks[chunks.length - 1]!.push(item)
    index++
  }
  return chunks
}

/** Sliding windows of `size` items. `eachCons([1, 2, 3], 2)` → `[[1, 2], [2, 3]]`; a `size` larger than the input gives `[]`. */
export function eachCons<T>(items: Iterable<T>, size: number): T[][] {
  assertInteger(size, 'size', 1)
  const list = Array.from(items)
  const windows: T[][] = []
  for (let start = 0; start + size <= list.length; start++) {
    windows.push(list.slice(start, start + size))
  }
  return windows
}

/** Indexes items by a property name or a function. Later items win on duplicate keys. `keyBy([{ id: 1 }], 'id')` → `Map { 1 => { id: 1 } }`. */
export function keyBy<T, K extends keyof T>(items: Iterable<T>, key: K): Map<T[K], T>
export function keyBy<T, K>(items: Iterable<T>, key: (item: T) => K): Map<K, T>
export function keyBy<T>(items: Iterable<T>, key: PropertyKey | ((item: T) => unknown)): Map<unknown, T> {
  const map = new Map<unknown, T>()
  for (const item of items) {
    const value = typeof key === 'function' ? key(item) : (item as Record<PropertyKey, unknown>)[key]
    map.set(value, item)
  }
  return map
}

/** Values of one property from every item. `pluck([{ id: 1 }, { id: 2 }], 'id')` → `[1, 2]`. */
export function pluck<T, K extends keyof T>(items: Iterable<T>, key: K): T[K][] {
  return Array.from(items, (item) => item[key])
}

/** Transposes a matrix of rows. `transpose([[1, 2], [3, 4]])` → `[[1, 3], [2, 4]]`; ragged rows throw a `TypeError`. */
export function transpose<T>(rows: readonly (readonly T[])[]): T[][] {
  if (rows.length === 0) {
    return []
  }
  const width = rows[0]!.length
  for (const row of rows) {
    if (row.length !== width) {
      throw new TypeError(`transpose() needs rows of equal length, got ${row.length} and ${width}`)
    }
  }
  return Array.from({ length: width }, (_, column) => rows.map((row) => row[column]!))
}

/** One page of items, 1-based. Out-of-range pages give empty `data`. `paginate([1, 2, 3], 2, 2).data` → `[3]`. */
export function paginate<T>(items: Iterable<T>, page: number, perPage: number): Page<T> {
  assertInteger(page, 'page', 1)
  assertInteger(perPage, 'perPage', 1)
  const list = Array.from(items)
  const start = (page - 1) * perPage
  return {
    data: list.slice(start, start + perPage),
    page,
    perPage,
    total: list.length,
    lastPage: Math.ceil(list.length / perPage),
  }
}

/** Values of the given keys, as a tuple in the same order. `extract({ a: 1, b: 'x' }, 'b', 'a')` → `['x', 1]`. */
export function extract<T, K extends readonly (keyof T)[]>(obj: T, ...keys: K): { [I in keyof K]: T[K[I]] } {
  // The array-to-tuple cast is rejected on its own (TS2352); the intersection keeps the array type in the cast target.
  return keys.map((key) => obj[key]) as T[K[number]][] & { [I in keyof K]: T[K[I]] }
}

/** The first item matching `predicate` (or the first item when omitted). Throws `FCT_E073` (not found) when there is none. `firstOrFail([1, 2], x => x > 1)` → `2`. */
export function firstOrFail<T>(items: Iterable<T>, predicate?: (item: T) => boolean): T {
  for (const item of items) {
    if (predicate === undefined || predicate(item)) {
      return item
    }
  }
  throw new FactoriaError('FCT_E073', 'No item matches the given condition.')
}

/** Own enumerable string-keyed entries of an object. `toPairs({ a: 1 })` → `[['a', 1]]`. */
export function toPairs<T extends object>(obj: T): Pairs<T> {
  return Object.entries(obj) as Pairs<T>
}

/** Builds an object from `[key, value]` pairs; later pairs win. `fromPairs([['a', 1]])` → `{ a: 1 }`. */
export function fromPairs<K extends PropertyKey, V>(pairs: Iterable<readonly [K, V]>): { [P in K]: V } {
  return Object.fromEntries(pairs) as { [P in K]: V }
}

/** Shifts `n` items from the front to the back (negative `n` shifts from the back). `rotate([1, 2, 3], 1)` → `[2, 3, 1]`. */
export function rotate<T>(items: Iterable<T>, n: number): T[] {
  if (!Number.isInteger(n)) {
    throw new TypeError(`n must be an integer, got ${n}`)
  }
  const list = Array.from(items)
  if (list.length === 0) {
    return []
  }
  const shift = ((n % list.length) + list.length) % list.length
  return [...list.slice(shift), ...list.slice(0, shift)]
}

/** Groups items by `keyFn`, keys in first-seen order, items in original order. `sectionBy([1, 2, 3], x => x % 2)` → `[[1, [1, 3]], [0, [2]]]`. */
export function sectionBy<T, K>(items: Iterable<T>, keyFn: (item: T, index: number) => K): [K, T[]][] {
  const sections = new Map<K, T[]>()
  let index = 0
  for (const item of items) {
    const key = keyFn(item, index)
    const section = sections.get(key)
    if (section === undefined) {
      sections.set(key, [item])
    } else {
      section.push(item)
    }
    index++
  }
  return [...sections]
}

/** The first item, or `undefined` when empty. `head([1, 2])` → `1`. */
export function head<T>(items: Iterable<T>): T | undefined {
  for (const item of items) {
    return item
  }
  return undefined
}

/** Every item after the first. `tail([1, 2, 3])` → `[2, 3]`. */
export function tail<T>(items: Iterable<T>): T[] {
  return Array.from(items).slice(1)
}
```
