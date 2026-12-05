# @factoria-js/turbine

Serves a built app on several Node.js `cluster` workers: worker recycling, zero-downtime rolling reload and
crash-loop protection, plus a `concurrently()` worker-thread pool and the `turbine:*` commands.

```ts
import { concurrently, resolveWorkers } from '@factoria-js/turbine'

const workers = resolveWorkers('auto')
void workers
void concurrently
```

Use it on a virtual machine or in a container with several CPUs that runs one app. On Kubernetes, prefer one worker
per pod and scale replicas: a second process supervisor there only hides failures.

`turbine()` binds nothing and starts nothing; it contributes `turbine:start`, `turbine:reload`, `turbine:stop` and
`turbine:status`. A replacement worker must be listening before its predecessor stops, so the port never loses a
listener. The old worker drains first, bounded by `drainTimeoutMs` (default 10 000), then gets SIGTERM and finally
SIGKILL.

A worker that exits unexpectedly is respawned after a backoff from 100 ms, doubling, capped at 5 s. More than
`crashLoop.max` exits inside `crashLoop.windowMs` stops every worker with `FCT_E151`.

Each worker has its own memory, so a session, cache entry or rate-limit counter must live in a shared store.

`concurrently(tasks, { maxThreads })` runs CPU-bound work on worker threads and resolves in input order. A task names
its code by module and export, because a closure cannot cross a thread; the first failure rejects with `FCT_E154`
carrying the failing index and terminates the rest.
