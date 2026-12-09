# 0029. Turbine, a cluster supervisor

- **Status:** Accepted (2026-12-01, approved by the maintainer when the work was requested)
- **Date:** 2026-12-01
- **Relates to:** [ADR 0017](0017-lockstep-package-versions.md) (one version per package), [ADR 0028](0028-batch-5.md) (the batch this package ships in).

## Context

A Factoria app already keeps its code in memory after it boots once, so one Node.js process serves requests quickly. One process uses only one CPU core, though, and a long-running process can drift: memory grows, and a bad worker stays up until someone restarts it.

Teams that run Factoria on a virtual machine or in a container with several CPUs asked for a way to use every CPU and to recycle workers safely, without adding a separate process manager. Octane fills this role for Laravel.

Kubernetes already restarts, rolls out and load-balances pods, so a second supervisor there would hide failures from it.

## Decision

1. **`@factoria-js/turbine` is a cluster supervisor.** A primary process forks workers with `node:cluster`. The workers share one port, and the operating system spreads connections across them. `fct turbine:start` runs the workers. The plugin binds no services and starts nothing by itself.
2. **Workers are sized from the machine.** `--workers auto` (the default) uses the CPUs that the cgroup `cpu.max` quota allows, with a minimum of one.
3. **Workers are recycled by requests, memory or age.** Each limit is scaled by a random jitter (default `±0.1`), so workers do not recycle together. A replacement starts and must listen before the old worker is stopped. The stop order is fixed: the old worker is first disconnected from the primary (`worker.disconnect()`, waiting up to 1 s), so the primary hands it no new connection. Then it receives `SIGTERM` and drains for `drainTimeoutMs` (default 10 000 ms), and is killed with `SIGKILL` if it has not exited. The disconnect comes first because the primary schedules connections (SCHED_RR), so a connection it had just accepted could still reach a worker that was already shutting down. Measured with the same load: 15 failed requests of 33 380 before the change, and 0 of 51 838 after.
4. **Rolling reload.** `fct turbine:reload` (or `SIGHUP`) replaces the workers one at a time, so the port never has fewer listening workers than configured.
5. **Crash loops stop the supervisor.** More than `crashLoop.max` unexpected exits within `crashLoop.windowMs` (default 5 in 60 000 ms) stop every worker and fail with FCT_E169. The process exits with code 1, so the container platform restarts it.
6. **State is written to a file.** The primary writes `storage/framework/turbine.json` every second and on every change. `turbine:status` and `turbine:reload` read it. The file is written atomically and removed on stop.
7. **Stage 2 adds shared state and tasks.** `turbineStore()` is a cache store that lives in the primary, so the workers share its keys atomically. `tick()` runs a timer on one worker, or on every worker when asked. `concurrently()` runs CPU-bound tasks on a pool of worker threads, addressed by module and export, because closures cannot cross threads.
8. **A process is a Turbine worker only when the supervisor says so.** The supervisor sets `TURBINE_WORKER`. An IPC channel alone, as under PM2 or `child_process.fork`, does not make a process a worker.
9. **IPC sends handle a closed channel.** Every message from the primary to a worker has a send callback, so a channel that closes mid-send (EPIPE) is handled there and never raised as an unhandled `error` event. A `turbineStore()` request that reaches a closed channel rejects with FCT_E171 instead of crashing the primary.

## What Turbine deliberately is not

- It is not a load balancer for several machines.
- It does not share memory between workers. A memory store is per worker. `turbineStore()` is the shared exception: under Turbine it lives in the primary, and outside Turbine it falls back to an in-process store.
- It is not a Kubernetes tool. On Kubernetes we recommend one worker per pod, with the number of replicas set by the platform.
- It does not make a single request faster. It adds processes.

## Alternatives considered

- **PM2 or another external process manager.** It is a second supervisor to configure next to the app. Its workers have an IPC channel but are not Turbine workers, because the supervisor does not set `TURBINE_WORKER` for them, so `turbineStore()` falls back to an in-process store there.
- **Only the container platform.** Right for Kubernetes, but a VM or a single container with several CPUs then runs one core only.

## Consequences

- Positive: one command uses every CPU of a host, and long-running workers are recycled without downtime.
- Positive: crash loops fail loudly and the platform restarts the process.
- Negative: sessions, cache entries and rate-limit counters kept in memory are invisible to other workers. The Turbine README tells apps to use a shared store such as the database, Redis or `turbineStore()`.
- Negative: `turbineStore()` values must be JSON-compatible, and the store has a `maxEntries` limit (default 10 000).
- Negative: the supervisor adds a process to the deployment, which must be given the same environment as the app.
- Neutral: errors FCT_E168 to FCT_E172 cover the supervisor and its store, the tasks and the ticks.

## Amendment (2026-12-02)

Decision 3's stop order gains a drain step before the disconnect. Disconnecting alone was not enough: on `worker.disconnect()` the cluster child closes the app's HTTP servers, and `http.Server.close()` runs `closeIdleConnections()`, which also destroys a connection the primary had already handed to the worker but whose request had not been read yet. Under load a client then got `ECONNRESET` during a reload (the flaky `repeated reloads under concurrent requests` test).

The stop order is now: the primary sends `drain`; the worker preload stops every listener with `net.Server.prototype.close` (no idle-connection step), so the primary hands it no new connection, and it answers each connection it already accepted with `Connection: close`; it replies `drained` once no accepted connection is unanswered or in progress. The primary waits for `drained` for at most `drainTimeoutMs`, then disconnects, sends `SIGTERM` and kills with `SIGKILL` as before. An idle keep-alive connection that was already answered does not hold the drain; one that never sends a request holds it until `drainTimeoutMs`. Measured: a connection accepted before the reload and used after it was closed unanswered 3 of 3 times before the change and answered 3 of 3 after (now the test `reload answers a connection the old worker accepted before its request arrived`); in a classified stress, 3 resets in 20 runs before and 0 in 60 after. The decision itself, a replacement listening before the old worker stops, is unchanged.

## Amendment (2026-12-06)

Two parts of Stage 2 change; the Decision above is unchanged.

- **`concurrently()` reuses workers.** A worker that finished a task cleanly waits idle for 5 seconds (`IDLE_TIMEOUT_MS`) and serves the next task, in the same call or a later one. Workers with the same resource limits share a pool. A worker that timed out, was aborted, crashed or threw a non-JS error is terminated and never reused. Idle workers are unref'd, so they never keep the process alive. This replaces "one fresh thread per task". The API and FCT_E172 are unchanged.
- **HTTP/2 drains with `GOAWAY`.** When a worker starts draining, every open HTTP/2 session receives `GOAWAY`, so it takes no new streams, and its open streams finish before the worker stops. A TLS connection that negotiated `h2` is followed through its session, not as an HTTP/1 connection.
