# @factoria-js/dto

- **Version**: `1.3.0`
- **Directory**: `packages/dto`
- **Description**: Factoria typed data objects: validated, mapped, hidden-field-aware DTOs that are route schemas (inspired by spatie/laravel-data)

## README

# @factoria-js/dto

Typed data objects. Each field in a data class is a schema. One data class can be all of these:

- **the route schema.** Pass it as a route `body`, `query` or `response` schema directly, and `ctx.body` is typed as its value.
- **the validator.** `from()` turns a request body, a plain object or an ORM model into a frozen, typed value. It throws `FCT_E042` (422) and lists every failing field.
- **the response shape.** `toJSON()` drops hidden fields such as `password`.
- **the front-end type.** `toTypeScript()` writes `export interface …` declarations.

There are no runtime dependencies. Fields are [`@factoria-js/validator`](https://github.com/andikamc/factoria/blob/main/packages/validator/README.md) schemas, or any Standard Schema.

```ts
import { defineData } from '@factoria-js/dto'
import type { DataOf } from '@factoria-js/dto'
import { post } from '@factoria-js/http'
import { schema } from '@factoria-js/validator'

export const AddressData = defineData('Address', { city: schema.string(), zip: schema.string().optional() })

export const UserData = defineData(
  'User',
  {
    email: schema.string().email(),
    fullName: schema.string().min(1),
    password: schema.string().min(8),
    address: AddressData,
  },
  { mapInput: 'snake_case', hidden: ['password'] },
)

export type User = DataOf<typeof UserData>

// ctx.body is a User; a bad body is a 422 with pointers like #/body/address/city.
export const register = post('/users', { body: UserData }, ({ body, response }) => response.created(UserData.toJSON(body)))
```

## From a model

`from()` reads only the declared fields, each with a plain property read. It never spreads the input, walks its prototype or calls `toJSON()` on it. That makes it safe to pass an [`@factoria-js/orm`](https://github.com/andikamc/factoria/blob/main/packages/orm/README.md) model instance:

- **Column attributes** are read as they are, so `Temporal` values reach your schemas unchanged.
- **A relation** is read only when the data class declares it. Load it with `with()` first.
- **A relation that was not loaded** becomes a normal `FCT_E042` issue at its pointer (`Could not read books: …`). It is never a raw `FCT_E080`.

<!-- no-test -->
```ts
const author = await Author.query().with('books').firstOrFail()
const value = AuthorData.from(author)
return AuthorData.toJSON(value) // the password is not in the output
```

## API

| Member | What it does |
| --- | --- |
| `defineData(name, shape, options?)` | Makes a data class. A bad name, a field that is not a schema, or a `hidden`/`mapInput` entry that names an undeclared field throws a `TypeError`. |
| `Data.from(input)` | Returns the validated, frozen value. Throws `FCT_E042` with RFC 9457 issues (`#/address/city`). |
| `Data.safeFrom(input)` | Returns `{ ok: true, value }` or `{ ok: false, issues }`. |
| `Data.collection(inputs)` | Validates an array. Pointers start with the index (`#/2/email`). |
| `Data.toJSON(value)` | Removes hidden fields. Nested data classes use their own rules, and `Date` and Temporal values become ISO strings. |
| `Data.partial(name?)` | Makes every field optional, for `PATCH` bodies. Hidden fields and mapping carry over. |
| `toTypeScript(...data)` | Returns interfaces for the given data classes and every class they nest. Hidden fields are left out. |
| `isDataClass(value)` | Is `true` for a value made by `defineData`. |
| `DataOf<typeof Data>` | The value type. |

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `mapInput` | none | `'snake_case'` reads `fullName` from `full_name`, falling back to `fullName`. A record maps a field to an input key. Output always uses the field names. |
| `hidden` | `[]` | Fields left out of `toJSON()` and `toTypeScript()`. They are still validated and kept on the value. |

## Limits

- Field schemas must validate synchronously. Every `@factoria-js/validator` schema does. An async schema throws a `TypeError`.
- `toTypeScript()` describes the input JSON. `refine()` and `transform()` cannot be expressed. A schema from another vendor becomes `unknown`.
- There are no lazy or computed properties. Compute them in the handler.

## Credit

The idea and the shape of this package are inspired by [spatie/laravel-data](https://github.com/spatie/laravel-data) by [Spatie](https://spatie.be), the data-object package for Laravel (MIT licence). `@factoria-js/dto` is a separate implementation written for Factoria and TypeScript. No code was copied.

## Public entry point

`packages/dto/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/dto`: typed data objects that validate input, map names, hide fields and emit
 * TypeScript for front-ends. Inspired by spatie/laravel-data (https://github.com/spatie/laravel-data).
 */
export type * from './contracts.ts'
export { defineData, isDataClass } from './data.ts'
export { toTypeScript } from './typescript.ts'
```
