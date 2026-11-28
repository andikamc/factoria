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
}

export type JobHandler<P> = (payload: P, ctx: JobContext) => void | Promise<void>;

/** Input accepted by `defineJob`. */
export interface JobInput<P> {
  readonly name: string;
  readonly handler: JobHandler<P>;
  /** Additional attempts after the first one. Default 3. */
  readonly retries?: number;
  /** Delay in ms before retry n (the last entry repeats). Default `[1000, 5000, 30000]`. */
  readonly backoff?: readonly number[];
  /** Abort and fail an attempt after this many ms. */
  readonly timeoutMs?: number;
  /** Default queue for this job. */
  readonly queue?: string;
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
}

/** Storage backend for a queue. */
export interface QueueDriver {
  readonly name: string;
  push(input: PushInput): Promise<void>;
  /** Atomically reserve the next available job; two workers never get the same row. */
  reserve(queue: string, workerId: string, now: number): Promise<ReservedJob | null>;
  /** Delete a finished job. */
  complete(job: ReservedJob): Promise<void>;
  /** Put a job back with an incremented attempt count, available at `availableAt`. */
  release(job: ReservedJob, availableAt: number): Promise<void>;
  /** Move a job to the failed store. */
  fail(job: ReservedJob, error: Error): Promise<void>;
  failed(): Promise<readonly FailedJob[]>;
  /** Re-dispatch a failed job; returns false when the id is unknown. */
  retryFailed(id: string | number): Promise<boolean>;
  size(queue: string): Promise<number>;
  /** Counts waiting, delayed, running and failed jobs (for one queue or all queues). */
  stats?(queue: string | undefined, now: number): Promise<QueueStats>;
  /** Removes a waiting or delayed job by id; returns false if missing or already reserved. */
  cancel?(id: string | number, now: number): Promise<boolean>;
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
  dispatch<P>(job: Job<P>, payload: P, options?: DispatchOptions): Promise<void>;
  /** Run the worker loop. */
  work(options?: WorkOptions): Promise<WorkResult>;
  failed(): Promise<readonly FailedJob[]>;
  retry(id: string | number | 'all'): Promise<number>;
  size(queue?: string): Promise<number>;
  /** Counts waiting, delayed, running and failed jobs (for `queue`, or across all queues when omitted). */
  stats(queue?: string): Promise<QueueStats>;
  /** Cancels a waiting or delayed job by id, returning true when removed. */
  cancel(id: string | number): Promise<boolean>;
}

/** Test double that records dispatches instead of storing them. */
export interface FakeQueue extends Queue {
  readonly dispatched: readonly { readonly job: Job<never>; readonly payload: unknown; readonly options: DispatchOptions }[];
  assertDispatched<P = unknown>(job: Job<P> | string, predicate?: (payload: P) => boolean): void;
  assertNotDispatched(job: Job<never> | string): void;
  assertNothingDispatched(): void;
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
