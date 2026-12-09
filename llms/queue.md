# @factoria-js/queue

- **Version**: `1.2.0`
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

## Features (opt-in)

Priority, unique and debounce keys, job history, and trace propagation are off by default. Turn them on with `features: true` on the database driver:

```ts
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, databaseQueueDriver, defineJob } from '@factoria-js/queue'

declare const db: DatabaseManager

const driver = databaseQueueDriver({
  database: () => db,
  features: true,
  keepCompleted: true,
  keepFailed: true,
  pruneMs: 30 * 24 * 60 * 60 * 1000,
})
const queue = createQueue({ driver })
const sync = defineJob<{ id: number }>({ name: 'invoice.sync', handler: () => {} })

await queue.dispatch(sync, { id: 1 }, { priority: 0, unique: { key: 'invoice:1', forMs: 60_000 } })
```

Run `queueFeaturesMigration()` once after `queueMigration()` to add the columns and the history table (or let `autoCreate` create them on first use):

```ts
import { queueFeaturesMigration, queueMigration } from '@factoria-js/queue'

export default [queueMigration(), queueFeaturesMigration()]
```

- **Priority:** `priority` (lower runs first, default 0). Within one priority, jobs run in availability order, then id.
- **Unique:** `unique: { key }` drops a dispatch with the same key while a job with it is pending or running (`{ dispatched: false, reason: 'duplicate' }`). `forMs` also drops repeats for that many ms after the job completed; it needs `keepCompleted`, and it is refused with FCT_E144 without it.
- **Debounce:** `debounce: { key, ms }` keeps one pending job per key: a later dispatch replaces its payload and waits `ms` more (`reason: 'debounced'`).
- **History and prune:** `queue.history({ status, queue, since, limit })` lists finished jobs, newest first. `queue.prune(olderThanMs?)` deletes history older than the age, or `pruneMs` when omitted. The `queue:prune --older-than <ms>` command does the same from the shell.
- **Trace propagation:** a dispatch inside a trace stores its trace headers with the job, and the worker runs the handler under them. Each job also publishes the `factoria:job.process` tracing channel with `job`, `queue`, `id` and `attempt`.

### Concurrency and limits

A worker runs one job at a time by default. Pass `concurrency` (1 to 256) to `work()`, `queue:work --concurrency <n>`, or `inlineWorker: { concurrency }` to run that many jobs in parallel in one process. Concurrency 1 is the sequential loop of earlier releases.

Limits are set per job and are shared by all workers of the database driver with `features: true`:

```ts
import { defineJob } from '@factoria-js/queue'

const send = defineJob<{ to: string }>({
  name: 'mail.send',
  concurrency: 2,
  rateLimit: { max: 10, perMs: 1000 },
  handler: async () => {},
})
```

- **`concurrency`:** at most this many of the job running at once, across all workers.
- **`rateLimit`:** at most `max` starts per `perMs` window, across all workers.

A throttled job is put back for a short wait and keeps its attempt count, so waiting never uses up its retries. Limits are ignored by the sync driver and by the driver without `features`. Run `queueLimitsMigration()` once after `queueFeaturesMigration()` to create the rate table (`autoCreate` creates it on first use).

### Chains and batches

A chain runs its steps in order: each step starts when the one before it completes. A batch runs its jobs in parallel, with `then`, `catch` and `finally` callbacks that each fire once. Both need `features: true` and `queueFlowsMigration()`; without the feature they throw FCT_E144.

```ts
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, databaseQueueDriver, defineJob } from '@factoria-js/queue'

declare const db: DatabaseManager

const queue = createQueue({ driver: databaseQueueDriver({ database: () => db, features: true }) })
const fetchOrder = defineJob<{ orderId: number }>({ name: 'order.fetch', handler: () => {} })
const charge = defineJob<{ orderId: number }>({ name: 'order.charge', handler: () => {} })
const notify = defineJob<{ orderId: number }>({ name: 'order.notify', handler: () => {} })
const alert = defineJob<{ failedJob?: string; error?: string }>({ name: 'order.alert', handler: () => {} })

// A chain: fetch, then charge, then notify. If a step fails for good, `alert` runs with the failure.
await queue.chain?.([
  { job: fetchOrder, payload: { orderId: 7 } },
  { job: charge, payload: { orderId: 7 } },
  { job: notify, payload: { orderId: 7 } },
], { catch: { job: alert, payload: {} } })

// A batch: every job runs in parallel. `then` runs when they all succeed; `finally` runs once either way.
const batch = await queue.batch?.(
  [{ job: fetchOrder, payload: { orderId: 8 } }, { job: fetchOrder, payload: { orderId: 9 } }],
  { name: 'nightly-orders', then: { job: notify, payload: {} }, finally: { job: notify, payload: {} } },
)
const status = batch === undefined ? undefined : await queue.findBatch?.(batch.id) // { total, pending, failed, progress, finishedAt, cancelledAt }
```

- **Chain:** only the first step is queued. The rest wait in its row and are queued when the step completes. A step that fails for good stops the chain and dispatches `catch` with `{ failedJob, error }` merged into its payload.
- **Batch:** `then` runs when no job failed, or with `allowFailures: true` even when some did. `catch` runs once, at the first failure, unless `allowFailures` is true. `finally` runs once whenever the batch finishes. Each callback receives `{ batchId }`.
- **Progress:** `queue.findBatch(id)` reports the counters and a 0 to 100 `progress`.
- **Cancel:** `queue.cancelBatch(id)` deletes the batch's pending jobs and dispatches `finally`. Jobs already running finish, but they fire no other callback.
- **Flows:** a parent job that waits for children is a batch whose `then` is the parent job. There is no separate flow API.
- **Testing:** `fake()` records chains and batches. `assertChained(names)` and `assertBatched(predicate)` check them, and `run()` runs them in order.

### Waiting for signals

A handler can wait for an external signal without using up an attempt. `ctx.waitForSignal(name, { timeoutMs })` returns the payload of the signal once it has arrived. Until then the job is parked, and a later `queue.signal(jobId, name, payload)` makes it runnable again. Needs `features: true` and `queueSignalsMigration()`.

```ts
import type { DatabaseManager } from '@factoria-js/database'
import { createQueue, databaseQueueDriver, defineJob } from '@factoria-js/queue'

declare const db: DatabaseManager

const queue = createQueue({ driver: databaseQueueDriver({ database: () => db, features: true }) })

const shipOrder = defineJob<{ orderId: number }>({
  name: 'order.ship',
  handler: async (payload, ctx) => {
    const carrier = await ctx.waitForSignal?.<{ carrier: string }>('carrier-assigned', { timeoutMs: 60_000 })
    console.log(payload.orderId, carrier)
  },
})

await queue.dispatch(shipOrder, { orderId: 7 })
// Later, from a webhook or another job:
await queue.signal?.(42, 'carrier-assigned', { carrier: 'dhl' })
```

- **Replay:** the handler runs again from the top when its signal arrives, so everything before `waitForSignal` must be idempotent. `waitForSignal` then returns the stored payload.
- **Timeout:** with `timeoutMs`, a job that is still waiting past its deadline fails with FCT_E145. That is a normal failure: it spends an attempt and follows the retries. Without `timeoutMs` the job waits until its signal arrives.
- **Unknown job:** `queue.signal` returns `false` and stores nothing.
- **Cleanup:** a job's signal rows are deleted when the job completes or fails for good.
- **Sandbox:** `waitForSignal` is not available inside a `sandbox` job, because the worker has no database.

### Sandboxed jobs

A job can run in a worker thread instead of in-process, with a timeout and resource limits. Give `sandbox` in place of `handler`:

```ts
import { defineJob } from '@factoria-js/queue'

const resize = defineJob<{ src: string; out: string }>({
  name: 'image.resize',
  sandbox: {
    module: './jobs/resize.mjs',
    export: 'default',
    timeoutMs: 30_000,
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  },
})
```

The module's named export (default `'default'`) is called with `(payload, { attempt, jobId, queue })`. Each attempt gets a fresh worker. The payload and result cross as structured clones. A relative `module` path resolves against the working directory. A timeout terminates the worker and fails the attempt; a worker error fails it with its message and stack. Give exactly one of `handler` and `sandbox`: otherwise `defineJob` throws a RangeError.

**Flag-off guarantee:** without `features: true`, the driver's SQL and behaviour are those of earlier releases. The priority, unique and debounce options then throw FCT_E144 instead of being ignored, and `history()` and `prune()` do nothing.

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
export { createQueueFeatureTables, createQueueTables, databaseQueueDriver, queueTablesSql } from './database-driver.ts'
export type { DatabaseDriverOptions } from './database-driver.ts'
export { fake } from './fake.ts'
export { loggedJob } from './activity.ts'
export { queueFeaturesMigration, queueFlowsMigration, queueLimitsMigration, queueMigration, queueSignalsMigration } from './migration.ts'
export type { QueueFeaturesMigrationOptions, QueueMigrationOptions } from './migration.ts'
export { defineJob } from './job.ts'
export { queue } from './plugin.ts'
export type { QueueConfig } from './plugin.ts'
export { createQueue } from './queue.ts'
export type { QueueOptions } from './queue.ts'
export { runWorker } from './run-worker.ts'
export type { RunWorkerOptions } from './run-worker.ts'
```
