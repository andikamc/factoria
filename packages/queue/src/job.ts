import { DEFAULT_QUEUE } from './contracts.ts'
import type { Job, JobInput } from './contracts.ts'

/** Delay in ms before retry n; the last entry repeats. */
export const DEFAULT_BACKOFF: readonly number[] = [1000, 5000, 30_000]

/** Defines a job: a named handler with a retry policy. */
export function defineJob<P>(input: JobInput<P>): Job<P> {
  if (input.name.trim() === '') throw new RangeError('A job needs a non-empty name.')
  const retries = input.retries ?? 3
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError(`Job "${input.name}": retries must be a whole number >= 0.`)
  const backoff = input.backoff ?? DEFAULT_BACKOFF
  if (backoff.some((ms) => !Number.isFinite(ms) || ms < 0)) throw new RangeError(`Job "${input.name}": backoff entries must be >= 0.`)
  if (input.timeoutMs !== undefined && !(input.timeoutMs > 0)) throw new RangeError(`Job "${input.name}": timeoutMs must be > 0.`)
  return {
    kind: 'job',
    name: input.name,
    handler: input.handler,
    retries,
    backoff,
    timeoutMs: input.timeoutMs,
    queue: input.queue ?? DEFAULT_QUEUE,
  }
}
