# @factoria-js/activity-log

- **Version**: `1.2.0`
- **Directory**: `packages/activity-log`
- **Description**: Factoria activity log: an explicit, human-readable log of business events with causer, subject and properties (inspired by spatie/laravel-activitylog)

## README

# @factoria-js/activity-log

An explicit, human-readable log of business events: "Ana approved invoice #12". Each entry has a log name, a
description, an optional event name, a subject, a causer and free-form properties, stored in one `activity_log`
table through `@factoria-js/database`.

For column-level diffs ("`status` changed from `draft` to `paid`") use the change history of `@factoria-js/orm`
(`Model.define(…, { history: true })`, table `model_changes`). The two are complementary: the ORM records what
changed automatically, this package records what someone meant, when your code says so. Nothing here diffs models.

## Setup

```ts
import { activityLog, activityLogMigration } from '@factoria-js/activity-log'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'

export const plugins = [database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: 'app.sqlite' }) } })), activityLog({ logName: 'app' })]

// migrations/0001_activity_log.ts
export default activityLogMigration()
```

The migration creates `activity_log` (`id`, `log_name`, `description`, `event`, `subject_type`, `subject_id`,
`causer_type`, `causer_id`, `properties` as JSON text, `batch_id`, `created_at`) with indexes on
`(subject_type, subject_id)`, `(causer_type, causer_id)` and `log_name`.

To record outcome, error summary and request metadata, also run `activityLogOutcomeMigration()` (adds
`outcome`, `error_name`, `error_message`, `ip`, `user_agent`, `request_id`). Writes without it keep working.

```ts
import { activityLogOutcomeMigration } from '@factoria-js/activity-log'

export const outcomeMigration = activityLogOutcomeMigration()
```

## Usage

The service is bound as `activityLog`. The builder is immutable: every call returns a new builder.

```ts
import type { ActivityLog } from '@factoria-js/activity-log'

export async function approve(activity: ActivityLog, user: { readonly id: number }) {
  const entry = await activity.in('billing').on({ type: 'invoice', id: 12 }).by(user).with({ amount: 5 }).event('approved').log('Invoice approved')
  return entry?.id
}
```

Without `by()` the causer is the actor of the current request (`setActor()` in `@factoria-js/core`, the same value
the ORM history uses). `by(null)` means "nobody". Properties named `password`, `token`, `secret` and the other
keys `redact()` of `@factoria-js/core` hides are stored as `[REDACTED]`, at any depth.

### Outcomes and request metadata

```ts
import type { HttpContext } from '@factoria-js/core'
import type { ActivityLog } from '@factoria-js/activity-log'

export async function charge(activity: ActivityLog, ctx: HttpContext, err: unknown) {
  await activity.in('billing').request(ctx).outcome('failure', err).log('Charge failed')
}
```

- `outcome('success' | 'failure', error?)` stores the outcome and, for `error`, only `name` and `message`.
- `request(ctx)` captures `clientIp`, the `User-Agent` header (truncated to 255 characters) and `requestId` when available.

### Batches

```ts
import type { ActivityLog } from '@factoria-js/activity-log'

export async function importInvoices(activity: ActivityLog, ids: readonly number[]) {
  await activity.batch(async (log) => {
    for (const id of ids) await log.on({ type: 'invoice', id }).log('Invoice imported')
  })
}
```

Every entry written inside shares one `batch_id` (a UUID).

### Queries

```ts
import type { ActivityLog } from '@factoria-js/activity-log'

export async function history(activity: ActivityLog) {
  const page = await activity.forSubject({ type: 'invoice', id: 12 }, { limit: 20 })
  const older = await activity.forSubject({ type: 'invoice', id: 12 }, { limit: 20, before: page.at(-1)?.id })
  const byAna = await activity.causedBy({ id: 1, type: 'user' })
  const billing = await activity.inLog('billing')
  const failed = await activity.query({ logName: 'billing', subject: { type: 'invoice', id: 12 }, outcome: 'failure', limit: 20 })
  return { older, byAna, billing, failed }
}
```

Results are newest first. `before` is the `id` of the last entry of the previous page.

### Cleanup

`prune({ olderThanDays })` deletes older entries and returns how many went. There is no command; call it from a
`@factoria-js/scheduler` task:

```ts
import type { ActivityLog } from '@factoria-js/activity-log'

export const pruneActivity = (activity: ActivityLog) => activity.prune({ olderThanDays: 90 })
```

### Tamper-evident chain

With `hashChain: true`, each entry stores `prev_hash` and `hash = SHA-256(prev_hash || canonical JSON of the entry)`. Run
`activityLogHashChainMigration()` first. `hashChain: { key }` uses HMAC-SHA256 instead, so someone with write access to the table
cannot recompute the hashes without the key.

```ts
import { activityLogHashChainMigration } from '@factoria-js/activity-log'

export const chainMigration = activityLogHashChainMigration()
```

`verifyActivityChain({ database, key?, from?, to?, batchSize? })` walks the entries in batches and returns
`{ ok, checked, firstBad? }`. `firstBad` gives the id and reason (`hash`, `link` or `missing-hash`). The `activity:verify` command
runs it and exits non-zero with `FCT_E156`; set `ACTIVITY_LOG_HASH_KEY` in the environment when the chain uses a key.

Concurrency: on SQLite, writers are serialised, so each insert reads the last hash and writes its own in one transaction. On
PostgreSQL or MySQL two concurrent writers may read the same predecessor; verification then reports a `link` break instead of
forking the chain silently. Rows written before the migration are not hashed and are skipped.

## Options

| Option       | Default          | Meaning                                                                 |
| ------------ | ---------------- | ----------------------------------------------------------------------- |
| `enabled`    | `true`           | `false` writes nothing; `log()` resolves with `undefined`.              |
| `logName`    | `'default'`      | Log used when `in()` is not called.                                     |
| `table`      | `'activity_log'` | Table name; give `activityLogMigration()` the same name.                |
| `causerType` | `'user'`         | Type of a causer that has none, including the request actor.            |
| `redact`     | `[]`             | Extra dotted property paths to redact.                                  |

Bad input throws `FCT_E042`; bad options throw `FCT_E024`.

## Credit

Inspired by [spatie/laravel-activitylog](https://github.com/spatie/laravel-activitylog) (MIT licence). This is a
separate implementation for Factoria, no code copied.

## Public entry point

`packages/activity-log/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/activity-log`: an explicit, human-readable log of business events ("Ana approved
 * invoice #12"). Inspired by spatie/laravel-activitylog (https://github.com/spatie/laravel-activitylog).
 * Column-level change history is `@factoria-js/orm`'s job, not this package's.
 */
// Type-only and erased on emit: the module augmentations of this package (container bindings) must be
// reachable when it is built on its own (see @factoria-js/security's index for the full reason).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { DEFAULT_ACTIVITY_TABLE, activityLogHashChainMigration, activityLogMigration, activityLogOutcomeMigration } from './migration.ts'
export { activityLog } from './plugin.ts'
export { createActivityLog } from './service.ts'
export { verifyActivityChain } from './verify.ts'
export { activityVerifyCommand } from './command.ts'
```
