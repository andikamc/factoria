/**
 * Public contracts for `@factoria-js/queue`. Types only: no runtime code lives here
 * so consumers (scheduler, notifications) can depend on the shapes alone.
 */
import type { Actor, Logger } from '@factoria-js/core';

/** Default queue name used when a job or dispatch does not name one. */
export const DEFAULT_QUEUE = 'default';

/** Context handed to a job handler on every attempt. */
export interface JobContext {
  /** 1-based attempt number. */
  readonly attempt: number;
  /** Row id of the job in the driver (null for the sync driver). */
  readonly jobId: string | number | null;
  /** Queue the job was reserved from. */
  readonly queue: string;
  /** Aborted when `timeoutMs` elapses. */
  readonly signal: AbortSignal;
  /** The actor that dispatched the job (`currentActor()` at dispatch), when there was one. */
  readonly actor?: Actor;
  /** Child logger bound with `{ job, jobId }` for this job attempt. */
  readonly logger: Logger;
  /**
   * Waits for the external signal `name` (sent with `queue.signal(jobId, name, payload)`) and returns its payload.
   * Replay model: the job parks without using an attempt, and the handler runs again from the top when the signal
   * arrives, so everything before this call must be idempotent. Database driver with `features: true` only; not
   * available inside a `sandbox` job.
   */
  readonly waitForSignal?: <T = unknown>(name: string, options?: { readonly timeoutMs?: number }) => Promise<T>;
}

export type JobHandler<P> = (payload: P, ctx: JobContext) => void | Promise<void>;

/** Input accepted by `defineJob`. */
export interface JobInput<P> {
  readonly name: string;
  /** The handler, run in-process. Give exactly one of `handler` and `sandbox`. */
  readonly handler?: JobHandler<P>;
  /** Additional attempts after the first one. Default 3. */
  readonly retries?: number;
  /** Delay in ms before retry n (the last entry repeats). Default `[1000, 5000, 30000]`. */
  readonly backoff?: readonly number[];
  /** Abort and fail an attempt after this many ms. */
  readonly timeoutMs?: number;
  /** Default queue for this job. */
  readonly queue?: string;
  /**
   * Runs the job in a worker thread instead of `handler`: the module's named export (default `'default'`) is called with
   * `(payload, { attempt, jobId, queue })`. Give exactly one of `handler` and `sandbox`. See `SandboxOptions`.
   */
  readonly sandbox?: SandboxOptions;
  /**
   * At most this many of this job running at once, across all workers. Enforced by the database driver with
   * `features: true`; the sync driver and the flag-off driver ignore it.
   */
  readonly concurrency?: number;
  /**
   * At most `max` starts of this job per `perMs` window, across all workers. Same enforcement as `concurrency`.
   * A throttled job waits for the next window and keeps its attempt count.
   */
  readonly rateLimit?: RateLimit;
}

/** A job that runs in a worker thread: the module, the export to call, and the limits of the worker. */
export interface SandboxOptions {
  /** The module to import. A relative path resolves against the app root (the working directory). */
  readonly module: string | URL;
  /** The export to call with `(payload, { attempt, jobId, queue })`. Default `'default'`. */
  readonly export?: string;
  /** Terminates the worker and fails the attempt after this many ms. Default: no limit. */
  readonly timeoutMs?: number;
  /** Passed to the worker as its `resourceLimits` (heap and stack sizes). */
  readonly resourceLimits?: { readonly maxOldGenerationSizeMb?: number; readonly maxYoungGenerationSizeMb?: number; readonly stackSizeMb?: number };
}

/** A job's start limit: `max` starts per `perMs` milliseconds. */
export interface RateLimit {
  readonly max: number;
  readonly perMs: number;
}

/** A defined job. */
export interface Job<P = unknown> {
  readonly kind: 'job';
  readonly name: string;
  readonly handler: JobHandler<P>;
  readonly retries: number;
  readonly backoff: readonly number[];
  readonly timeoutMs: number | undefined;
  readonly queue: string;
  readonly concurrency: number | undefined;
  readonly rateLimit: RateLimit | undefined;
}

/**
 * Minimal structural view of a database transaction. Any `@factoria-js/database`
 * transaction satisfies it; it is used for the transactional outbox.
 */
export interface QueueTransaction {
  rawQuery(sql: string, bindings?: readonly unknown[]): Promise<unknown>;
}

export interface DispatchOptions {
  /** Do not make the job available before now + delayMs. */
  readonly delayMs?: number;
  /** Target queue; defaults to the job's queue. */
  readonly queue?: string;
  /**
   * Write the job row inside this database transaction (transactional outbox):
   * a rollback drops the job, a commit makes it durable.
   */
  readonly transaction?: QueueTransaction;
  /** Lower runs first. Needs `features: true` on the database driver. Default 0. */
  readonly priority?: number;
  /**
   * Keeps one job per key while one is pending or running: a dispatch with the same key is dropped
   * (`{ dispatched: false, reason: 'duplicate' }`). Needs `features: true` on the database driver.
   */
  readonly unique?: UniqueOptions;
  /**
   * Keeps one pending job per key: a later dispatch replaces its payload and makes it available `ms` later
   * (`{ dispatched: false, reason: 'debounced' }`). Needs `features: true` on the database driver.
   */
  readonly debounce?: DebounceOptions;
}

/** The `unique` option of a dispatch. */
export interface UniqueOptions {
  /** Dispatches with the same key are duplicates while one is pending or running. */
  readonly key: string;
  /** After the job completed, a dispatch with the same key is still a duplicate for this many ms. Requires `keepCompleted`. */
  readonly forMs?: number;
}

/** The `debounce` option of a dispatch. */
export interface DebounceOptions {
  /** Finds the pending job to replace. */
  readonly key: string;
  /** Quiet period: the job becomes available this many ms after the latest dispatch. */
  readonly ms: number;
}

/** What a dispatch with `unique` or `debounce` did. A plain dispatch resolves with nothing. */
export interface DispatchResult {
  readonly dispatched: boolean;
  readonly reason?: 'duplicate' | 'debounced';
  /** Row id of the job when a new row was written (database driver with `features: true`). */
  readonly id?: string | number;
}

/** Final state recorded in the job history. */
export type HistoryStatus = 'completed' | 'failed' | 'cancelled';

/** Filters of `queue.history(query)`. */
export interface HistoryQuery {
  readonly status?: HistoryStatus;
  readonly queue?: string;
  /** Only rows finished at or after this epoch-ms time. */
  readonly since?: number;
  /** At most this many rows, newest first. Default 100, at most 1000. */
  readonly limit?: number;
}

/** A finished job recorded by the database driver with `keepCompleted` or `keepFailed`. */
export interface JobHistoryEntry {
  readonly jobId: string | number;
  readonly queue: string;
  readonly name: string;
  readonly status: HistoryStatus;
  /** Attempts made, including the last one. */
  readonly attempts: number;
  /** The exception of a failed job; null otherwise. */
  readonly error: string | null;
  /** The payload of a failed job (kept for inspection); absent otherwise. */
  readonly payload?: unknown;
  /** The job's unique or debounce key, when it had one. */
  readonly uniqueKey?: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

/** A job row as reserved by a driver. */
export interface ReservedJob {
  readonly id: string | number;
  readonly queue: string;
  readonly name: string;
  readonly payload: unknown;
  /** Attempts made before this reservation. */
  readonly attempts: number;
  /** The dispatcher's actor, when the job was dispatched with one. */
  readonly actor?: Actor;
  /** The dispatcher's trace headers (`traceCarrier()`). Database driver with `features: true` only. */
  readonly trace?: Readonly<Record<string, string>>;
  /** The job's unique or debounce key. Database driver with `features: true` only. */
  readonly uniqueKey?: string;
  /** When the job was reserved, in epoch ms. Database driver with `features: true` only. */
  readonly startedAt?: number;
  /** The chain this step belongs to: the steps after it and the catch step, as JSON. Database driver with `features: true` only. */
  readonly chain?: string;
  /** The batch this job belongs to. Database driver with `features: true` only. */
  readonly batchId?: string;
}

/** A job that exhausted its attempts. */
export interface FailedJob {
  readonly id: string | number;
  readonly queue: string;
  readonly name: string;
  readonly payload: unknown;
  readonly exception: string;
  readonly failedAt: string;
  /** The dispatcher's actor, kept so a retried job runs as the same actor. */
  readonly actor?: Actor;
}

export interface PushInput {
  readonly name: string;
  readonly queue: string;
  readonly payload: unknown;
  readonly availableAt: number;
  readonly transaction?: QueueTransaction | undefined;
  /** `currentActor()` at dispatch; drivers store it with the job and return it on `reserve`. */
  readonly actor?: Actor | undefined;
  readonly priority?: number | undefined;
  readonly unique?: UniqueOptions | undefined;
  readonly debounce?: DebounceOptions | undefined;
  /** `traceCarrier()` at dispatch; only the database driver with `features: true` stores it. */
  readonly trace?: Readonly<Record<string, string>> | undefined;
  /** The chain's remaining steps, as JSON; only the database driver with `features: true` stores it. */
  readonly chain?: string | undefined;
}

/** One step of a chain or batch: the job, its payload, and the dispatch options it runs with. */
export interface FlowStep {
  readonly job: Job<never>;
  readonly payload: unknown;
  readonly options?: DispatchOptions;
}

/** A batch to create with its jobs: its name, the jobs' ids to fill in, and the callbacks it fires. */
export interface BatchInput {
  readonly id: string;
  readonly name?: string | undefined;
  readonly total: number;
  readonly options: BatchOptions;
}

/** A callback of a batch or chain, stored as plain data: it runs later, possibly in another worker. */
export interface StoredCallback {
  readonly name: string;
  readonly queue: string;
  readonly payload: unknown;
}

/** The callbacks of a batch. Each receives `{ batchId }` merged into its payload. */
export interface BatchOptions {
  readonly then?: StoredCallback | undefined;
  readonly catch?: StoredCallback | undefined;
  readonly finally?: StoredCallback | undefined;
  /** When true, `then` runs even if some jobs failed; `catch` still runs (once) on the first failure. */
  readonly allowFailures?: boolean | undefined;
}

/** A batch's counters, as `queue.findBatch` reports them. */
export interface BatchStatus {
  readonly id: string;
  readonly name: string | null;
  readonly total: number;
  readonly pending: number;
  readonly failed: number;
  /** 0 to 100: the share of the batch's jobs that have finished. */
  readonly progress: number;
  readonly finishedAt: number | null;
  readonly cancelledAt: number | null;
}

/** The chain or batch a finished job belongs to, and what its completion or final failure does to it. */
export interface FlowEffects {
  /** On completion: the next chain step, with the steps after it kept in its `chain` column. */
  readonly next?: { readonly name: string; readonly queue: string; readonly payload: unknown; readonly availableAt: number; readonly chain?: string | undefined };
  /** On a final failure: the chain's catch callback, dispatched once the chain stops. */
  readonly catch?: StoredCallback | undefined;
  /** The batch row to update. `failed` is true for a final failure; `allowFailures` mirrors the batch's option. */
  readonly batch?: { readonly id: string; readonly failed: boolean } | undefined;
}

/** Storage backend for a queue. */
export interface QueueDriver {
  readonly name: string;
  push(input: PushInput): Promise<DispatchResult | void>;
  /** Atomically reserve the next available job; two workers never get the same row. */
  reserve(queue: string, workerId: string, now: number): Promise<ReservedJob | null>;
  /** Delete a finished job. `flow` updates its batch and dispatches its chain's next step in the same transaction. */
  complete(job: ReservedJob, flow?: FlowEffects): Promise<void>;
  /** Stores a chain's first step and its batch in one transaction; the batch is written before any of its jobs. */
  pushFlow?(steps: readonly PushInput[], batch?: BatchInput): Promise<DispatchResult>;
  /** Reads one batch's counters. */
  findBatch?(id: string): Promise<BatchStatus | undefined>;
  /**
   * Looks up a signal sent to a job for `name`. Returns the payload (`undefined` payload when none was sent), or
   * `{ none: true }` when the job has not been signalled.
   */
  readSignal?(jobId: string | number, name: string): Promise<{ readonly none: true } | { readonly none: false; readonly payload: unknown }>;
  /** Stores a signal for a job (replacing a payload already stored for the same name), and makes the job runnable now. */
  sendSignal?(jobId: string | number, name: string, payload: unknown, now: number): Promise<boolean>;
  /**
   * Parks a job waiting for a signal: releases it at `availableAt` without counting the attempt, and records `deadline`
   * (epoch ms, when the wait has a timeout) so the re-run can tell a timed-out wait from a fresh one.
   */
  parkJob?(job: ReservedJob, availableAt: number, deadline: number | undefined): Promise<void>;
  /** The deadline a parked job was given, or undefined when it was parked without one or is not parked. */
  readDeadline?(jobId: string | number): Promise<number | undefined>;
  /** Cancels a batch: marks it cancelled and deletes its pending (unreserved) jobs. Returns the rows removed. */
  cancelBatch?(id: string, now: number): Promise<number>;
  /**
   * Put a job back, available at `availableAt`. `refund` gives back the attempt the reserve counted (a throttled
   * job did not run, so it must not use up its retries). Drivers without `features` ignore it.
   */
  release(job: ReservedJob, availableAt: number, options?: { readonly refund?: boolean }): Promise<void>;
  /**
   * Admits a reserved job under its `concurrency` and `rateLimit` across all workers; false when it must wait.
   * Optional: drivers without `features: true` do not enforce limits.
   */
  admit?(job: ReservedJob, limits: { readonly concurrency?: number; readonly rateLimit?: RateLimit }, now: number): Promise<boolean>;
  /** Move a job to the failed store. `flow` counts it against its batch and stops or continues its chain. */
  fail(job: ReservedJob, error: Error, flow?: FlowEffects): Promise<void>;
  failed(): Promise<readonly FailedJob[]>;
  /** Re-dispatch a failed job; returns false when the id is unknown. */
  retryFailed(id: string | number): Promise<boolean>;
  size(queue: string): Promise<number>;
  /** Counts waiting, delayed, running and failed jobs (for one queue or all queues). */
  stats?(queue: string | undefined, now: number): Promise<QueueStats>;
  /** Removes a waiting or delayed job by id; returns false if missing or already reserved. */
  cancel?(id: string | number, now: number): Promise<boolean>;
  /** Job history, newest first. Only the database driver with `features: true` keeps it. */
  history?(query: HistoryQuery): Promise<readonly JobHistoryEntry[]>;
  /** Deletes history finished more than `olderThanMs` ago (the driver's `pruneMs` when undefined); returns the rows removed. */
  pruneHistory?(olderThanMs: number | undefined, now: number): Promise<number>;
}

/** Job counts by state returned by `queue.stats()`. */
export interface QueueStats {
  /** Jobs ready to be reserved now. */
  readonly waiting: number;
  /** Jobs scheduled for the future (`availableAt > now`). */
  readonly delayed: number;
  /** Jobs currently reserved by a worker. */
  readonly running: number;
  /** Jobs in the failed store. */
  readonly failed: number;
}

export interface WorkOptions {
  readonly queue?: string;
  /** Process at most one job and return. */
  readonly once?: boolean;
  /** Stop after this many jobs. */
  readonly maxJobs?: number;
  /** Poll interval in ms when idle. Default 500. */
  readonly pollMs?: number;
  /** Jobs this worker runs at once, 1 to 256. Default 1: one job at a time. */
  readonly concurrency?: number;
  /** Aborting stops the loop after the current job. */
  readonly signal?: AbortSignal;
}

export interface WorkResult {
  readonly processed: number;
  readonly failed: number;
}

export interface Queue {
  /** Register jobs so workers can resolve them by name. */
  register(...jobs: readonly Job<never>[]): void;
  dispatch<P>(job: Job<P>, payload: P, options?: DispatchOptions): Promise<DispatchResult | void>;
  /** Run the worker loop. */
  work(options?: WorkOptions): Promise<WorkResult>;
  failed(): Promise<readonly FailedJob[]>;
  retry(id: string | number | 'all'): Promise<number>;
  size(queue?: string): Promise<number>;
  /** Counts waiting, delayed, running and failed jobs (for `queue`, or across all queues when omitted). */
  stats(queue?: string): Promise<QueueStats>;
  /** Cancels a waiting or delayed job by id, returning true when removed. */
  cancel(id: string | number): Promise<boolean>;
  /** Finished jobs recorded with `keepCompleted` / `keepFailed`, newest first. Empty without `features: true`. */
  history?(query?: HistoryQuery): Promise<readonly JobHistoryEntry[]>;
  /** Deletes history finished more than `olderThanMs` ago (default: the driver's `pruneMs`); returns the rows removed. */
  prune?(olderThanMs?: number): Promise<number>;
  /** Runs the steps in order: each step dispatches the next when it completes. Needs `features: true`. */
  chain?(steps: readonly ChainStep[], options?: ChainOptions): Promise<DispatchResult>;
  /** Runs the jobs in parallel, with `then`/`catch`/`finally` callbacks that fire once. Needs `features: true`. */
  batch?(steps: readonly ChainStep[], options?: BatchRunOptions): Promise<{ readonly id: string; readonly total: number }>;
  /** A batch's counters and progress, or undefined when it does not exist. */
  findBatch?(id: string): Promise<BatchStatus | undefined>;
  /** Cancels a batch: its pending jobs are deleted and its callbacks stop (`finally` still runs). */
  cancelBatch?(id: string): Promise<number>;
  /**
   * Sends the signal `name` to a job waiting in `waitForSignal`, with an optional payload, and makes the job runnable
   * again. Returns false when the job does not exist. Needs `features: true` on the database driver.
   */
  signal?(jobId: string | number, name: string, payload?: unknown): Promise<boolean>;
}

/** One step of `queue.chain()` or `queue.batch()`: a job, its payload, and the dispatch options it uses. */
export interface ChainStep {
  readonly job: Job<never>;
  readonly payload?: unknown;
  readonly options?: DispatchOptions;
}

/** Options of `queue.chain()`. `catch` runs with `{ failedJob, error }` merged into its payload when a step fails for good. */
export interface ChainOptions {
  readonly catch?: { readonly job: Job<never>; readonly payload?: unknown };
}

/** Options of `queue.batch()`. Each callback receives `{ batchId }` merged into its payload. */
export interface BatchRunOptions {
  readonly name?: string;
  readonly then?: { readonly job: Job<never>; readonly payload?: unknown };
  readonly catch?: { readonly job: Job<never>; readonly payload?: unknown };
  readonly finally?: { readonly job: Job<never>; readonly payload?: unknown };
  /** When true, `then` runs even if some jobs failed. */
  readonly allowFailures?: boolean;
}

/** Test double that records dispatches instead of storing them. */
export interface FakeQueue extends Queue {
  readonly dispatched: readonly { readonly job: Job<never>; readonly payload: unknown; readonly options: DispatchOptions }[];
  assertDispatched<P = unknown>(job: Job<P> | string, predicate?: (payload: P) => boolean): void;
  assertNotDispatched(job: Job<never> | string): void;
  assertNothingDispatched(): void;
  /** Runs the recorded chains and batches in order, as the database driver would: each step, then its callbacks, once. */
  run(): Promise<void>;
  /** Asserts a chain was dispatched with these job names, in this order. */
  assertChained(names: readonly string[]): void;
  /** Asserts a batch was dispatched whose options and jobs satisfy `predicate`. */
  assertBatched(predicate?: (batch: { readonly total: number; readonly name?: string }) => boolean): void;
}

/** Options of `loggedJob(handler, options)`. */
export interface LoggedJobOptions<P = unknown> {
  /** Job name written to each log line. */
  readonly name: string;
  /** Logger the activity lines are written to. */
  readonly logger: Logger;
  /**
   * Extra fields merged into each log line, computed from the payload. Keys `job`, `jobId`, `queue`,
   * `attempt` and `ms` are reserved and never overridden. A throwing function logs the line without them.
   */
  readonly fields?: (payload: P, ctx: JobContext) => Readonly<Record<string, unknown>>;
}
