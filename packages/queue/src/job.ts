import { DEFAULT_QUEUE } from './contracts.ts'
import type { Job, JobInput, SandboxOptions } from './contracts.ts'
import { sandboxHandler } from './sandbox.ts'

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
  if (input.concurrency !== undefined && (!Number.isInteger(input.concurrency) || input.concurrency < 1)) throw new RangeError(`Job "${input.name}": concurrency must be a whole number >= 1.`)
  if (input.rateLimit !== undefined && (!Number.isInteger(input.rateLimit.max) || input.rateLimit.max < 1 || !(input.rateLimit.perMs > 0))) {
    throw new RangeError(`Job "${input.name}": rateLimit needs a whole max >= 1 and a perMs > 0.`)
  }
  const { handler, sandbox } = input
  if ((handler === undefined) === (sandbox === undefined)) throw new RangeError(`Job "${input.name}": give exactly one of handler and sandbox.`)
  const runnable = handler ?? sandboxHandler<P>(input.name, sandbox as SandboxOptions)
  return {
    kind: 'job',
    name: input.name,
    handler: runnable,
    retries,
    backoff,
    timeoutMs: input.timeoutMs,
    queue: input.queue ?? DEFAULT_QUEUE,
    concurrency: input.concurrency,
    rateLimit: input.rateLimit,
  }
}
