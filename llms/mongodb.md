# @factoria-js/mongodb

- **Version**: `1.3.0`
- **Directory**: `packages/mongodb`
- **Description**: Factoria MongoDB: a typed document ODM with injection-safe queries and transactions

## README

# @factoria-js/mongodb

A typed document ODM for MongoDB. It is separate from `@factoria-js/database` (SQL only) and mirrors the ORM's ergonomics. The official `mongodb` driver is imported lazily inside `connect()`.

## Define a document

<!-- file: users.ts -->
```ts
import { defineDocument, field } from '@factoria-js/mongodb'

export const Users = defineDocument('users', {
  email: field.string().unique(),
  name: field.string(),
  age: field.int().optional(),
  tags: field.array(field.string()),
  createdAt: field.date().autoCreate(),
})
```

## Connect and query

```ts
import { createMongoManager } from '@factoria-js/mongodb'
import { Users } from './users.ts'

const manager = createMongoManager({ url: 'mongodb://127.0.0.1:27017/?replicaSet=rs0', database: 'app' })
await manager.connect()

const users = manager.model(Users)
await users.syncIndexes() // creates unique indexes; safe to repeat

const ann = await users.create({ email: 'ann@example.test', name: 'Ann', tags: ['admin'] })
const same = await users.findOrFail(ann.id) // ids are ObjectId hex strings

const adults = await users.query().where('age', '>', 30).orderBy('age', 'desc').limit(10).get()
const page = await users.query().where('tags', 'admin').paginate(1, 15)
const total: number = page.total
```

## Transactions

Transactions need a replica set.

```ts
import { createMongoManager } from '@factoria-js/mongodb'
import { Users } from './users.ts'

const manager = createMongoManager({ url: 'mongodb://127.0.0.1:27017/?replicaSet=rs0', database: 'app' })
const users = manager.model(Users)

await manager.transaction(async (session) => {
  await users.create({ email: 'tx@example.test', name: 'Tx', tags: [] }, { session })
})
```

## Safety

- Unknown fields are rejected on `create` and `update` (no mass assignment).
- Values are type-checked against the schema. An object such as `{ $ne: null }` is never interpreted as an operator and is refused.
- `where(field, operator, value)` accepts only the listed operators. An unknown name, including an inherited object member such as `constructor` or `__proto__`, fails with `FCT_E070` "Unknown operator".
- Field names starting with `$` or containing `.` are refused.
- A unique violation becomes `FCT_E083` (422) with a `#/body/<field>` pointer; a missing document is `FCT_E073` (404).

## Plugin

<!-- no-test -->
```ts
import { mongo } from '@factoria-js/mongodb'

// app.use(mongo({ url, database })) binds 'mongo' and closes the client on app:terminating.
```

## Public entry point

`packages/mongodb/src/index.ts`

```ts
import type { Model, ModelDefinition, Schema } from './contracts.ts'
import { bindModel } from './manager.ts'

export type * from './contracts.ts'
export { field } from './fields.ts'
export { createMongoManager } from './manager.ts'
export { mongo } from './plugin.ts'

/** Declares a typed document collection; bind it to a manager with `manager.model(definition)`. */
export function defineDocument<S extends Schema>(name: string, schema: S): ModelDefinition<S> {
  return {
    name,
    schema,
    bind: (manager): Model<S> => bindModel(manager, name, schema),
  }
}
```
