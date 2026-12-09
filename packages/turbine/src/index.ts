/** Counts the CPUs a worker pool may use: `availableParallelism()` capped by the cgroup CPU quota, at least 1. */
export { defaultWorkers } from './cpus.ts'
/** Starts the Turbine primary: cluster workers, recycling, rolling reload, crash-loop protection and a state file. */
export { startTurbine } from './supervisor.ts'
/** The `@factoria-js/turbine` plugin: adds the `turbine:start`, `turbine:reload`, `turbine:stop` and `turbine:status` commands. */
export { turbine } from './plugin.ts'
/** A cache store shared by every Turbine worker, atomic across them. */
export { turbineStore } from './store.ts'
/** Runs a function every `everyMs`, once per cluster by default (`scope: 'cluster'`), or in every worker. */
export { tick } from './tick.ts'
/** Runs CPU-bound tasks on a pool of worker threads in the current process. */
export { concurrently } from './concurrent.ts'
export type { CrashLoopOptions, TurbineHandle, TurbineOptions, TurbineState, TurbineWorkerState, TurbineWorkerInfo } from './supervisor.ts'
export type { TurbineCacheStore, TurbineStoreConfig, TurbineStoreOptions } from './store.ts'
export type { TickHandle, TickOptions } from './tick.ts'
export type { ConcurrentTask, ConcurrentOptions } from './concurrent.ts'
