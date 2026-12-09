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
