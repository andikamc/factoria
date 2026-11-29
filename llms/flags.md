# @factoria-js/flags

- **Version**: `1.0.1`
- **Directory**: `packages/flags`
- **Description**: Factoria feature flags: OpenFeature-compatible evaluation with a database provider

## README

# @factoria-js/flags

Feature flags with an OpenFeature-compatible evaluation API and a built-in database provider. No runtime dependencies.

## Set up

```ts
import { flags } from '@factoria-js/flags'

export const plugin = flags({ defaultContext: { environment: 'production' } })
```

The plugin binds `'flags'` (a `FlagClient`). Without a `provider` it reads the table `factoria_feature_flags(key, enabled, rollout_percent, variants JSON, rules JSON)` from the `'db'` binding and creates it on first use. A change in the table is visible to every process on the next evaluation.

## Evaluate

```ts
import { createDatabaseFlagProvider, createFlagClient } from '@factoria-js/flags'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'

const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }))
const provider = createDatabaseFlagProvider({ database: () => db })
const client = createFlagClient(provider)

export async function example(userId: string) {
  await provider.save({ key: 'new-checkout', enabled: true, rolloutPercent: 10 })
  const on = await client.getBooleanValue('new-checkout', false, { targetingKey: userId })
  const details = await client.getBooleanDetails('new-checkout', false, { targetingKey: userId })
  // details: { flagKey, value, variant: 'on' | 'off', reason: 'SPLIT' }
  return { on, reason: details.reason }
}
```

`getBooleanValue`, `getStringValue`, `getNumberValue` and `getObjectValue` return the value; the `…Details` versions return `{ flagKey, value, variant, reason, errorCode?, errorMessage? }`. Evaluation never throws: an unknown flag, a missing `targetingKey` for a partial rollout, a wrong type or a failing database returns your default with `reason: 'ERROR'` and an `errorCode` (`FLAG_NOT_FOUND`, `TARGETING_KEY_MISSING`, `TYPE_MISMATCH`, `GENERAL`).

## How a flag decides

1. `enabled = false` → your default (`reason: 'DISABLED'`).
2. The first matching **rule** wins (`reason: 'TARGETING_MATCH'`): `{ attribute, operator, value, variant }` with `equals`, `notEquals`, `in`, `notIn`, `contains`, `startsWith`, `endsWith`, `gt`, `gte`, `lt`, `lte`, tested against the evaluation context.
3. `rolloutPercent` 100 → `on`; 0 → `off`.
4. Otherwise the user's **bucket** decides (`reason: 'SPLIT'`): the first 4 bytes of `SHA-256("<flagKey>:<targetingKey>")` as an unsigned integer, modulo 100; the user is in when the bucket is below `rolloutPercent`.

The bucket depends only on the flag key and the user, so a user keeps their answer across requests, processes, machines and releases, and raising a rollout from 10 % to 25 % only adds users.

`variants` maps `on` / `off` (and any rule variant) to values: `{ "on": "dark", "off": "light" }` for a string flag. Boolean flags need no variants.

<!-- no-test -->
```ts
await provider.save({
  key: 'beta',
  enabled: true,
  rolloutPercent: 0,
  rules: [{ attribute: 'plan', operator: 'in', value: ['pro', 'team'], variant: 'on' }],
})
```

## Public entry point

`packages/flags/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/flags`: OpenFeature-compatible evaluation, a database
 * provider and stable percentage rollouts.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { bucketOf, inRollout } from './bucket.ts'
export { createFlagClient } from './client.ts'
export { createDatabaseFlagProvider } from './database-provider.ts'
export { resolveFlag } from './evaluate.ts'
export { flags } from './plugin.ts'
```
