# @factoria-js/validator

- **Version**: `1.0.0`
- **Directory**: `packages/validator`
- **Description**: Factoria validator: typed schemas implementing Standard Schema v1

## README

# @factoria-js/validator

`@factoria-js/validator` provides immutable, typed schemas that implement Standard Schema v1 (`vendor: 'factoria'`). Schemas can parse values synchronously or validate through the Standard Schema interface; `@factoria-js/http` accepts them directly. The examples below are checked against the public exports and types (**tested**).

## 1. Install

Install from GitHub Packages: an app from `fct new` already has `@factoria-js:registry=https://npm.pkg.github.com/` in its `.npmrc`, and needs a GitHub token with `read:packages` in `~/.npmrc`. In this monorepo, `@factoria-js/validator` is a workspace package. The license is the internal-use license in [`LICENSE`](https://github.com/andikamc/factoria/blob/main/LICENSE).

## 2. Builders

Import `schema` and compose schemas for primitives and collections. `Infer<S>` extracts the output type, and `InferInput<S>` extracts the accepted input type.

| Builder | Accepted value and output | Example |
|---|---|---|
| `schema.string()` | String | `schema.string().email()` |
| `schema.number()` | Finite number | `schema.number().int().positive()` |
| `schema.coerceNumber()` | Number or numeric string → number | `schema.coerceNumber().int()` |
| `schema.boolean()` | Boolean | `schema.boolean()` |
| `schema.coerceBoolean()` | Boolean or `'true'`, `'false'`, `'1'`, `'0'` → boolean | `schema.coerceBoolean()` |
| `schema.literal(value)` | Exact string, number, boolean, or `null` | `schema.literal('active')` |
| `schema.enum(values)` | One string from a non-empty tuple | `schema.enum(['admin', 'user'])` |
| `schema.array(item)` | Array validated item-by-item | `schema.array(schema.string())` |
| `schema.object(shape)` | Object described by its fields | `schema.object({ name: schema.string() })` |
| `schema.union(members)` | Output of the first matching member | `schema.union([schema.string(), schema.number()])` |
| `schema.record(value)` | Record whose values use one schema | `schema.record(schema.number())` |
| `schema.record(key, value)` | Record validating both keys and values | `schema.record(schema.string().min(2), schema.number())` |
| `schema.preprocess(fn, inner)` | Transforms raw input before `inner` validates | `schema.preprocess((v) => v || undefined, schema.string().optional())` |
| `schema.unknown()` | Any value | `schema.unknown()` |

```ts
import { schema } from '@factoria-js/validator'
import type { Infer, InferInput } from '@factoria-js/validator'

const userSchema = schema.object({
  name: schema.string().trim().min(1),
  role: schema.enum(['admin', 'member']),
  age: schema.coerceNumber().int().optional(),
})
type User = Infer<typeof userSchema>
type UserInput = InferInput<typeof userSchema>

const user: User = userSchema.parse({ name: ' Ada ', role: 'admin', age: '37' })
const input: UserInput = { name: 'Ada', role: 'member', age: 37 }
void user
void input
```

`schema.dateOnly()` accepts a `YYYY-MM-DD` string that is a real calendar date and outputs a `Temporal.PlainDate`; `2026-02-31` is refused, never clamped. `schema.dateRange({ maxDays, defaultDays, today })` accepts `{ from, to }` of such dates, refuses `from` after `to`, and caps the inclusive span at `maxDays`. When `defaultDays` is set and both `from` and `to` are absent (or input is `undefined`), it defaults to the last `defaultDays` days ending today using the **UTC** calendar date (`Temporal.Now.plainDateISO('UTC')`), unless `today` overrides the clock (useful in tests).

```ts
import { schema } from '@factoria-js/validator'

const report = schema.dateRange({ maxDays: 31, defaultDays: 7 })
const period = report.parse({ from: '2026-01-01', to: '2026-01-31' })
const defaulted = schema.dateRange({
  defaultDays: 7,
  today: Temporal.PlainDate.from('2026-01-10'),
}).parse({})
const day = schema.dateOnly().optional().parse(undefined)
void period
void defaulted
void day
```

## 3. Modifiers

Modifiers return new schema instances; they do not mutate the original schema. The common `Schema` modifiers are `optional()`, `nullable()`, `default(valueOrFactory)`, `describe(text)`, `refine(predicate, message)`, and `transform(mapper)`. Strings also support `min`, `max`, `length`, `email`, `url`, `uuid`, `regex`, `trim`, and `toLowerCase`. Numbers support `min`, `max`, `int`, and `positive`; arrays support `min` and `max`.

Object schemas support `extend`, `pick`, `omit`, and `partial`.

```ts
import { schema, toJsonSchema } from '@factoria-js/validator'

const original = schema.string()
const normalized = original.trim().toLowerCase().min(2)
const optionalName = normalized.optional()
const withDefault = schema.string().optional().default('guest')
const even = schema.number().int().refine((value) => value % 2 === 0, 'Must be even')
const labelLength = schema.string().transform((value) => value.length)
const Address = schema.object({ city: schema.string().describe('City name') }).describe('Mailing address')
const User = schema.object({ address: Address })
const json = toJsonSchema(User, { definitions: new Map([[Address, 'Address']]) })
void original
void optionalName
void withDefault
void even
void labelLength
void json
```

Modifier order matters: `.optional().default(x)` keeps the default, but `.default(x).optional()` drops it. Put `default()` after `optional()` when the default should apply to an absent value.

## 4. Object unknown-key modes

Object schemas strip unknown keys by default. `.strip()` selects that behavior explicitly; `.strict()` reports unknown keys as issues; `.passthrough()` copies unknown keys except `__proto__`, `constructor`, and `prototype`. Parsed object and record outputs are prototype-less objects.

```ts
import { schema } from '@factoria-js/validator'

const fields = { name: schema.string() }
const strip = schema.object(fields).parse({ name: 'Ada', extra: true })
const strict = schema.object(fields).strict().safeParse({ name: 'Ada', extra: true })
const passthrough = schema.object(fields).passthrough().parse({ name: 'Ada', extra: true })
void strip
void strict
void passthrough
```

## 5. Standard Schema interop

Every built-in schema implements Standard Schema v1 and can be passed directly to packages that accept that contract. `parse()` throws `ValidationError` with all issues; `safeParse()` returns a Standard Schema success or failure result without throwing. Foreign Standard Schema objects can be nested in objects, arrays, unions, and records. Their validators may be asynchronous when used through `['~standard'].validate()` or by an integrating package.

```ts
import type { StandardSchemaV1 } from '@factoria-js/core'
import { schema, ValidationError } from '@factoria-js/validator'

const upper = {
  '~standard': {
    version: 1,
    vendor: 'example',
    validate(value: unknown) {
      return typeof value === 'string'
        ? { value: value.toUpperCase() }
        : { issues: [{ message: 'Expected string' }] }
    },
  },
} satisfies StandardSchemaV1<string, string>

const combined = schema.object({ label: upper })
const parsed = combined.parse({ label: 'hello' })
const result = combined.safeParse({ label: 4 })
try {
  combined.parse({ label: 4 })
} catch (error) {
  if (error instanceof ValidationError) console.log(error.issues)
}
void parsed
void result
```

## 6. Union failures

`schema.union([...])` tries members in order and returns the first successful result. If no member matches, it reports one issue at the union path (`No union member matched`); it does not combine the individual member failures.

```ts
import { schema } from '@factoria-js/validator'

const id = schema.union([schema.string(), schema.coerceNumber()])
const result = id.safeParse(true)
// result.issues contains one issue: “No union member matched”.
void result
```

## 7. Reference

Value exports from `@factoria-js/validator`:

| Export | Purpose |
|---|---|
| `schema` | Schema builder for primitive, object, array, union, preprocess, date, and record schemas. |
| `ValidationError` | Error thrown by `parse()` with structured issues. |
| `toJsonSchema` | Converts a schema to JSON Schema 2020-12, with optional `$ref` `definitions`. |
| `isOptional` | Reports whether a schema accepts `undefined`. |

## Public entry point

`packages/validator/src/index.ts`

```ts
/**
 * `@factoria-js/validator` — typed schemas implementing Standard Schema v1 (`vendor: 'factoria'`).
 */
export { schema } from './builders.ts'
export { ValidationError } from './schema.ts'
export type * from './contracts.ts'
export { isOptional, toJsonSchema } from './json-schema.ts'
```
