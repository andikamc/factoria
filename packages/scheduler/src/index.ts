/**
 * Public API of `@factoria-js/scheduler`: fluent cron tasks evaluated with Temporal in the
 * task's zone, overlap and one-server locks on `@factoria-js/cache`, and `fct schedule:run`.
 */
// Type-only and erased on emit. `tsc -p tsconfig.build.json` checks one package at a time (and any package that
// imports this one reads this file too), so the module augmentations declared by the packages below (hook names,
// container bindings, request types) must be reachable from here. Without it the package builds in the root
// project but not on its own, and publishing fails.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/cache'
import type {} from '@factoria-js/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { cronMatches, nextCronRun, parseCron } from './cron.ts'
export { scheduler } from './plugin.ts'
export type { SchedulerConfig } from './plugin.ts'
export { createSchedule } from './schedule.ts'
export type { ScheduleOptions } from './schedule.ts'
