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
