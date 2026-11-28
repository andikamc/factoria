import type { Logger } from '@factoria-js/core'
import type { JobContext, JobHandler, LoggedJobOptions } from './contracts.ts'

/**
 * Wraps a job handler so each attempt logs 'Job started' and, on success, 'Job finished'. A failed
 * attempt logs 'Job failed' at warn level with the error, then rethrows it: the worker does not log
 * failures itself, so this is the only line for them.
 * Only identifiers, timing and the fields you pick are logged, never the payload: payloads can hold credentials.
 * The handler's result or error passes through unchanged, and a logger that throws never fails the job.
 */
export function loggedJob<P>(handler: JobHandler<P>, options: LoggedJobOptions<P>): JobHandler<P> {
  const { name, logger, fields } = options
  return async (payload: P, ctx: JobContext) => {
    const begun = Date.now()
    const extra = extraFields(fields, payload, ctx)
    activity(logger, 'info', 'Job started', { ...extra, job: name, jobId: ctx.jobId, queue: ctx.queue, attempt: ctx.attempt })
    try {
      await handler(payload, ctx)
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error))
      activity(logger, 'warn', 'Job failed', { ...extra, job: name, jobId: ctx.jobId, attempt: ctx.attempt, ms: Date.now() - begun, error: { name: cause.name, message: cause.message } })
      throw error
    }
    activity(logger, 'info', 'Job finished', { ...extra, job: name, jobId: ctx.jobId, attempt: ctx.attempt, ms: Date.now() - begun })
  }
}

/** The caller's extra fields for one attempt. A throwing function yields none: the line is still logged. */
function extraFields<P>(fields: LoggedJobOptions<P>['fields'], payload: P, ctx: JobContext): Readonly<Record<string, unknown>> {
  if (fields === undefined) return {}
  try {
    return fields(payload, ctx)
  } catch {
    return {}
  }
}

function activity(logger: Logger, level: 'info' | 'warn', message: string, fields: Record<string, unknown>): void {
  try {
    logger[level](fields, message)
  } catch {
    // Logging must never fail a job.
  }
}
