# @factoria-js/queue

- **Version**: `1.1.0`
- **Directory**: `packages/queue`
- **Description**: Factoria queue: jobs, retries, database driver with SKIP LOCKED, transactional outbox, workers

## README

# @factoria-js/queue

Background jobs with retries and backoff, a database driver that never hands one job to two workers, a transactional outbox, a `sync` driver and a `fake()` for tests.

## Define and dispatch a job

```ts
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { defineJob, queue } from '@factoria-js/queue'

export const sendInvoice = defineJob<{ invoiceId: number }>({
  name: 'invoice.send',
  retries: 3, // extra attempts after the first
  backoff: [1_000, 5_000, 30_000], // ms before retry 1, 2, 3 (the last entry repeats)
  timeoutMs: 30_000, // aborts ctx.signal and fails the attempt
  handler: async ({ invoiceId }, ctx) => {
    console.log(`sending invoice ${invoiceId}, attempt ${ctx.attempt}`)
  },
})

export const plugins = [
  database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: 'app.sqlite' }) } })),
  queue({ jobs: [sendInvoice] }), // driver: 'database' by default
]
```

`queue.dispatch(sendInvoice, { invoiceId: 7 }, { delayMs: 60_000, queue: 'billing' })` stores a row in `factoria_jobs`. Payloads must be JSON.

## Workers

```sh
fct queue:work --queue=billing,default   # until SIGTERM/SIGINT; the current job finishes first
fct queue:work --once                    # one job
fct queue:work --max-jobs=100
fct queue:failed                         # jobs that used all their attempts (FCT_E100)
fct queue:retry 12                       # or: fct queue:retry all
```

`runWorker(app, options?)` runs the same loop inside a script of your own. Create the app with `createApp({ ...config, role: 'worker' })` so `'web'`-only background loops (such as `inlineWorker`) stay disabled, then call `runWorker(app)`. It resolves the queue from the app, stops on SIGTERM, SIGINT or `options.signal`, shuts the app down and resolves an exit code: 0 when the worker stopped cleanly, 1 when the loop crashed (`onError` receives the error) or the shutdown failed. It never calls `process.exit`, so the entry file decides how the process ends.

Every job attempt dispatched through the `queue()` plugin (or `createQueue({ container, logger })`) runs inside `container.run()` so `inject()` works inside handlers on both the `sync` and `database` drivers. `ctx.logger` is a child of the application logger bound with `{ job, jobId }`.

## Run the worker inside the app

A small app needs no separate worker process: `queue({ inlineWorker: true })` runs the worker loop when the app is ready (only when `app.role === 'web'`, the default; skipped for `'worker'` and `'task'`) and stops it on shutdown, after the job in progress. Pass `{ queue, pollMs }` to choose the queues and the idle poll interval. It does nothing with the `'sync'` driver.

```ts
import { queue } from '@factoria-js/queue'

export const plugins = [queue({ inlineWorker: { queue: ['billing', 'default'], pollMs: 1000 } })]
```

## Inspect and cancel jobs

`queue.stats(queueName?)` returns `{ waiting, delayed, running, failed }` for the named queue (or across all queues when omitted; the `sync` driver returns zeros). `queue.cancel(id)` removes a waiting or delayed job and returns `true` when deleted (`false` if missing, already running, or on the `sync` driver).

## Create the queue tables

`queueMigration()` creates the job and failed-job tables from a migration. Pass the same `table` and `failedTable` names you give `queue()`.

```ts
import { queueMigration } from '@factoria-js/queue'

export default queueMigration()
```

## Log job attempts

`loggedJob(handler, { name, logger, fields })` logs each attempt: 'Job started', then 'Job finished', or 'Job failed' at warn level with the error before the error is rethrown. `fields(payload, ctx)` adds fields to each line. It cannot override `job`, `jobId`, `queue`, `attempt` or `ms`, and a function that throws logs the line without the extra fields. The payload itself is never logged.

## Two workers never run the same job

On PostgreSQL, MySQL and MariaDB a worker reserves with `SELECT … FOR UPDATE SKIP LOCKED` and an `UPDATE` in one transaction. On SQLite one atomic `UPDATE … WHERE id = (SELECT … LIMIT 1) … RETURNING *` does it. A reserved job whose worker died becomes available again after `visibilityMs` (default 5 minutes — keep it above your longest job). Every reservation counts as an attempt, so a job that crashes its worker cannot loop forever.

## Transactional outbox

Pass the transaction to `dispatch`: the job row is written in it. A rollback drops the job, a commit makes it durable — even if the process dies right after the commit.

```ts
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, databaseQueueDriver, defineJob } from '@factoria-js/queue'

declare const db: DatabaseManager

const welcome = defineJob<{ userId: number }>({ name: 'user.welcome', handler: () => {} })
const queue = createQueue({ driver: databaseQueueDriver({ database: () => db }) })

export async function register(email: string): Promise<void> {
  await db.transaction(async (trx) => {
    const created = await trx.from('users').insert({ email })
    await queue.dispatch(welcome, { userId: Number(created.insertId) }, { transaction: trx })
    // If anything above throws, the user row and the job are both rolled back.
  })
}
```

The queue tables must already exist when you dispatch inside a transaction (the transaction holds the connection, so they cannot be created lazily). Create them from a migration or at deploy time with `createQueueTables(db)`.

## The actor follows the job (audit columns stay filled in workers)

When `dispatch()` runs where `currentActor()` (from `@factoria-js/core`) returns an actor — typically an HTTP request after `setActor({ id, type, name })` — the queue stores that actor with the job: in the job row (database driver, outbox included) and in memory for the sync driver. Every attempt of the job then runs in a new request context whose actor is the stored one, so `currentActor()` inside the handler returns the dispatcher's actor and code that fills `created_by` / `updated_by` from it works the same in a worker as in the request. The actor is also on `ctx.actor`.

What else the job's context holds depends on the driver:

- **Database driver (and outbox):** the context starts **empty** apart from the actor. The job runs in a worker, possibly in another process, so nothing from the dispatching request is there; restore what you need explicitly (for a tenant, `runAsTenant()` from `@factoria-js/tenancy`).
- **Sync driver:** the job runs inline for the request, so its context starts with a **copy of the request's locals** as they were at dispatch: `currentTenant()` and anything else the request set still answer inside the job. Each attempt gets its own copy, and writes inside the job do not reach the request.

In both cases `memo()` from `@factoria-js/core` caches per attempt: memo entries are never copied, so a job never sees values the request computed, and nothing leaks between jobs of different users.

```ts
import { createRequestContext, currentActor, runWithContext, setActor } from '@factoria-js/core'
import { createQueue, defineJob } from '@factoria-js/queue'

const audit = defineJob<{ invoiceId: number }>({
  name: 'invoice.audit',
  handler: ({ invoiceId }, ctx) => {
    console.log(invoiceId, currentActor()?.id, ctx.actor?.name) // 7 42 Ana
  },
})
const queue = createQueue({ driver: 'sync' })

await runWithContext(createRequestContext(), async () => {
  setActor({ id: 42, type: 'user', name: 'Ana' })
  await queue.dispatch(audit, { invoiceId: 7 })
})
```

Storage: a job dispatched with an actor stores its payload as `{"$fct:job":1,"payload":…,"actor":…}`; a job without one keeps the plain payload JSON. Rows without the envelope run with no actor, so there is no migration. Only `id`, `type` and `name` are stored — keep the actor small and free of secrets.

A stored actor is validated when a worker reads the job: `id` must be a finite number or a string of 1 to 255 characters, and `type` and `name`, when present, strings of at most 255 characters; other fields are dropped. An invalid actor (a row edited by hand, or written by a buggy dispatcher) never fails the job: it is dropped with a warning (to the app logger under the `queue()` plugin, or `process.emitWarning` with code `FCT_QUEUE_INVALID_ACTOR` for a hand-built `databaseQueueDriver` without `logger`), and the job runs with no actor.

## Testing

```ts
import { defineJob, fake } from '@factoria-js/queue'

const job = defineJob<{ id: number }>({ name: 'report.build', handler: () => {} })
const queue = fake()

await queue.dispatch(job, { id: 3 })
queue.assertDispatched(job, (payload) => payload.id === 3)
queue.assertNotDispatched('other.job')
```

`queue({ driver: 'sync' })` runs jobs inline at dispatch time (with the same retry rules) and throws FCT_E100 when they keep failing.

## Job activity logging

`loggedJob(handler, { name, logger })` wraps a handler so each attempt logs `Job started` (job name, `jobId`, `queue`, `attempt`) and, on success, `Job finished` (job name, `jobId`, `attempt`, `ms`). The payload is never logged, because payloads can hold credentials. A failed attempt logs no `Job finished`. The handler's result or error passes through unchanged, and a logger that throws never fails the job.

```ts
import { createLogger } from '@factoria-js/core'
import { defineJob, loggedJob } from '@factoria-js/queue'

const logger = createLogger({ level: 'info' })

export const sendInvoice = defineJob({
  name: 'send-invoice',
  handler: loggedJob(
    async (payload: { invoiceId: string }) => {
      // send the invoice
    },
    { name: 'send-invoice', logger },
  ),
})
```

## Public entry point

`packages/queue/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/queue`: jobs with retries and backoff, a database driver
 * that reserves with SKIP LOCKED, a transactional outbox, a sync driver and a fake.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { DEFAULT_QUEUE } from './contracts.ts'
export { createQueueCommands } from './commands.ts'
export type { QueueCommand } from './commands.ts'
export { createQueueTables, databaseQueueDriver, queueTablesSql } from './database-driver.ts'
export type { DatabaseDriverOptions } from './database-driver.ts'
export { fake } from './fake.ts'
export { loggedJob } from './activity.ts'
export { queueMigration } from './migration.ts'
export type { QueueMigrationOptions } from './migration.ts'
export { defineJob } from './job.ts'
export { queue } from './plugin.ts'
export type { QueueConfig } from './plugin.ts'
export { createQueue } from './queue.ts'
export type { QueueOptions } from './queue.ts'
export { runWorker } from './run-worker.ts'
export type { RunWorkerOptions } from './run-worker.ts'
```
