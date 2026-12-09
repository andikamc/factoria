# @factoria-js/turbine

- **Version**: `1.1.0`
- **Directory**: `packages/turbine`
- **Description**: Factoria Turbine: serves a built Factoria app on several cluster workers with recycling, zero-downtime reload and crash-loop protection

## README

# @factoria-js/turbine

Turbine serves a built Factoria app on several Node.js processes at once. It adds worker recycling, zero-downtime rolling reload and crash-loop protection, and it gives you `turbine:*` commands to run and inspect it.

## What Turbine is, and what it is not

Node already keeps your app in memory after it boots once, so a single process serves requests quickly. Turbine does not make the app faster in that sense. It adds **processes**: a primary forks N workers with `node:cluster`, they share one port, and the operating system spreads connections across them. That lets one machine use all of its CPUs.

Turbine is not a load balancer for several machines, and it does not share memory between workers.

## When to use it

Use Turbine on a virtual machine or in a Docker container that has several CPUs and runs one Factoria app. It gives you more throughput on one host and keeps long-running workers healthy through recycling.

## When not to use it

On Kubernetes, prefer **one worker per pod** and scale the number of replicas instead. Kubernetes already restarts, rolls out and load-balances pods, so a second process supervisor only hides failures from it. Set `workers: 1` there, or do not run Turbine.

## Install

```sh
pnpm add @factoria-js/turbine
```

The package has one peer dependency, `@factoria-js/core`, which your app already has.

## Register the plugin

Add the plugin to your app, so the `turbine:*` commands appear in `fct`:

```ts
import { createApp } from '@factoria-js/core'
import { turbine } from '@factoria-js/turbine'

export const app = createApp({
  name: 'billing',
  plugins: [turbine()],
})
```

The plugin binds no services and starts nothing by itself. Only `fct turbine:start` runs the workers.

## Commands

| Command | What it does |
| --- | --- |
| `fct turbine:start` | Builds nothing; runs the built server on workers. Stays in the foreground until Turbine stops. |
| `fct turbine:reload` | Sends `SIGHUP` to the running primary: workers are replaced one at a time. |
| `fct turbine:stop` | Sends `SIGTERM` to the primary and waits up to 30 s for it to exit. |
| `fct turbine:status` | Prints the state file as a table of workers. Marks it stale when it is more than 5 s old. |

`turbine:start` needs a build first (`fct build`). Without one it fails with `FCT_E098`.

### Options of `turbine:start`

| Flag | Default | Meaning |
| --- | --- | --- |
| `--workers <n\|auto>` | `auto` | Worker count. `auto` uses the CPUs the cgroup quota allows, at least 1. |
| `--max-requests <n>` | none | Replace a worker after this many requests. |
| `--max-memory <mb>` | none | Replace a worker when its resident memory reaches this many MB. |
| `--max-age <ms>` | none | Replace a worker after this age in ms. |
| `--entry <path>` | config `entry` | Server entry inside the build directory. |
| `--out <dir>` | `dist` | Build directory. |

`NODE_ENV` defaults to `production`, as it does for `fct start`.

The same options exist on `startTurbine()` as `workers`, `maxRequests`, `maxMemoryMb`, `maxAgeMs`, `jitter` (default `0.1`), `drainTimeoutMs` (default `10000`), `crashLoop` (default `{ max: 5, windowMs: 60000 }`), `stateFile` and `env`.

## Recycling

A worker reports its request count and memory to the primary once a second. When it reaches a limit, the primary replaces it. Each worker's limit is the configured value scaled by a random factor within `±jitter`, so workers do not all recycle at the same moment.

Replacement is safe: the new worker must be listening before the old one is stopped. The old worker first drains: it stops accepting, so new connections go to the other workers, and it answers every connection it had already accepted, including one whose request has not arrived yet, with `Connection: close`. A connection that never sends a request holds the drain for at most `drainTimeoutMs`. The worker is then disconnected from the primary and receives `SIGTERM` so the app shuts down gracefully. It finishes its in-flight requests for up to `drainTimeoutMs`, and is then killed with `SIGKILL` if it has not exited.

HTTP/2 sessions drain too. When a worker starts draining, every open HTTP/2 session receives a `GOAWAY`, so the client sends no new streams on it; the streams already open finish, and the worker waits for them before it stops. A TLS connection that negotiated `h2` is followed through its session, not as an HTTP/1 connection.

## Rolling reload

`fct turbine:reload` (or `SIGHUP` to the primary) replaces every worker one at a time. A new worker starts first and must listen before its old counterpart stops, so the port never has fewer listening workers than configured. Requests keep flowing during a reload.

## Crash loops

A worker that exits unexpectedly is respawned after a backoff that starts at 100 ms, doubles, and is capped at 5 s. If more than `crashLoop.max` unexpected exits happen within `crashLoop.windowMs`, Turbine stops every worker and fails with `FCT_E169`. `turbine:start` then exits with code **1**, so Docker or Kubernetes restarts it.

## State file

Turbine writes `storage/framework/turbine.json` every second and on every change. It holds the primary pid, the entry, each worker's id, pid, state, request count and memory, the restart count and an `updatedAt` time. The file is written atomically and is removed when Turbine stops. `turbine:status` and `turbine:reload` read it.

## Shared state

Each worker has its own memory. A memory store is therefore **per worker**: a session, cache entry or rate-limit counter written by one worker is invisible to the others. Use a shared store instead, such as the database, Redis or another network store, for sessions, cache and rate limits.

## Shared store

`turbineStore()` is a cache store whose data lives in the primary, so every worker reads and writes the same keys and each operation is atomic across workers. Use it with `@factoria-js/cache` for counters, locks and short-lived values that must agree between workers:

```ts
import { cache } from '@factoria-js/cache'
import { turbineStore } from '@factoria-js/turbine'

cache({ default: 'shared', stores: { shared: turbineStore() } })
```

Values cross between processes as JSON, so they **must be JSON-compatible**: `undefined`, functions and class instances that do not survive `JSON.stringify` are refused with FCT_E171 before they are sent. The store keeps up to `store.maxEntries` entries (default 10 000); on overflow it drops expired entries first, then the oldest. It survives worker recycling and rolling reload, and it is cleared when Turbine stops.

Outside Turbine (no primary, for example `fct serve` or tests) it uses an in-process store with the same semantics. A process counts as a Turbine worker only when the supervisor started it (it sets `TURBINE_WORKER`); an IPC channel alone, as under PM2 or `child_process.fork`, does not. Pass `{ fallback: 'error' }` to fail with FCT_E171 instead.

## Ticks

`tick(name, fn, { everyMs, scope })` runs `fn` on a timer:

- `scope: 'cluster'` (default) runs it on **exactly one** worker. The primary hands the tick to another worker when its owner exits.
- `scope: 'worker'` runs it in **every** worker.

A run is skipped while the previous one is still running, and an error is written to stderr without stopping the worker. `tick` returns `{ stop() }`.

## Concurrent tasks

`concurrently(tasks, options)` runs CPU-bound work on a pool of worker threads in the current process and resolves with the results in input order:

```ts
import { concurrently } from '@factoria-js/turbine'

const ids: number[] = [1, 2, 3]
const reports = await concurrently(
  ids.map((id) => ({ module: new URL('./reports.ts', import.meta.url), export: 'build', args: [id] })),
  { maxThreads: 4, timeoutMs: 30_000 },
)
```

Code cannot be passed as a closure: a task names its code by **module and export**, and its `args` cross threads as structured clones. At most `maxThreads` threads run at once (default `min(4, availableParallelism())`), one per task. Workers are pooled: a worker that finished a task cleanly waits idle for 5 seconds and serves the next task, in this call or a later one, so a repeated task does not pay the thread start-up and module import again. An idle worker never keeps the process alive. A worker that timed out, was aborted, crashed or threw a non-JS error is terminated and never reused. The first failure rejects with FCT_E172, carries the failing `index` in its meta, and terminates the rest; so does `timeoutMs`. A call takes at most 1024 tasks (FCT_E168 beyond that).

## WebSockets and server-sent events

A connection stays on the worker that accepted it until it closes, so a long-lived connection is not moved by a reload. Broadcasts still reach every worker: `@factoria-js/broadcast` relays messages between processes through the database driver.

## Error codes

| Code | Meaning |
| --- | --- |
| `FCT_E168` | Invalid Turbine options, such as a worker count below 1 or a non-positive limit; also a `concurrently()` call with more than 1024 tasks. |
| `FCT_E169` | Worker crash loop: Turbine stopped every worker. Fix the crash, then restart. |
| `FCT_E170` | No running Turbine instance: no state file, or the recorded pid is not running. |
| `FCT_E171` | Turbine store unavailable: the primary did not answer in time, or a value is not JSON-compatible. |
| `FCT_E172` | Concurrent task failed: a task threw, could not be loaded, or exceeded `timeoutMs`. |

## Public entry point

`packages/turbine/src/index.ts`

```ts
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
```
