import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import type { JobContext, JobHandler, SandboxOptions } from './contracts.ts'

/**
 * The worker side, run with `eval: true`: it imports the module, calls the named export and posts the outcome back.
 * Inline rather than a separate file, because the build (`tsc`) emits only `.ts` sources into `dist`. An eval worker
 * is CommonJS, and dynamic `import()` still loads ES modules from there.
 */
const WORKER_SOURCE = `const { parentPort, workerData } = require('node:worker_threads')
;(async () => {
  try {
    const mod = await import(workerData.href)
    const fn = mod[workerData.exportName]
    if (typeof fn !== 'function') throw new TypeError('the sandbox export "' + workerData.exportName + '" is not a function')
    const result = await fn(workerData.payload, workerData.context)
    parentPort.postMessage({ ok: true, result: result === undefined ? null : result })
  } catch (error) {
    parentPort.postMessage({ ok: false, message: String(error?.message ?? error), stack: error?.stack === undefined ? undefined : String(error.stack) })
  }
})()`

/** Resolves a sandbox module to a URL: a relative path is taken from the app root (the working directory). */
function moduleHref(moduleRef: string | URL): string {
  if (moduleRef instanceof URL) return moduleRef.href
  if (moduleRef.startsWith('file:') || moduleRef.startsWith('/')) return pathToFileURL(moduleRef).href
  return pathToFileURL(`${process.cwd()}/${moduleRef}`).href
}

/**
 * Runs one attempt of a sandboxed job in a fresh worker thread. The worker imports the module and calls the named export;
 * the payload and the result cross as structured clones. `timeoutMs` terminates the worker and fails the attempt; a
 * worker error fails it with the message and stack. The result is discarded: the queue only needs success or failure.
 */
function runInWorker(options: SandboxOptions, payload: unknown, context: { readonly attempt: number; readonly jobId: string | number | null; readonly queue: string }, name: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { href: moduleHref(options.module), exportName: options.export ?? 'default', payload, context },
      ...(options.resourceLimits === undefined ? {} : { resourceLimits: options.resourceLimits }),
    })
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      if (error === undefined) resolve()
      else reject(error)
    }
    const timer = options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => finish(new FactoriaError('FCT_E100', `Sandboxed job "${name}" timed out after ${options.timeoutMs} ms.`, { meta: { job: name }, expose: false })), options.timeoutMs)
    worker.on('message', (message: { readonly ok: boolean; readonly message?: string; readonly stack?: string }) => {
      if (message.ok) finish()
      else finish(new Error(message.message ?? 'sandboxed job failed', { cause: message.stack }))
    })
    worker.on('error', (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))))
    // A worker that exits without posting its result failed: the module never ran to completion, so it is not success.
    worker.on('exit', (code) => finish(new Error(`Sandboxed job "${name}" exited${code === 0 ? '' : ` with code ${code}`} before reporting a result.`)))
  })
}

/**
 * The handler of a sandboxed job: every attempt runs in its own worker. `waitForSignal` is not available in a sandbox,
 * because the worker has no database; the context it receives carries only attempt, jobId and queue.
 */
export function sandboxHandler<P>(name: string, options: SandboxOptions): JobHandler<P> {
  return async (payload: P, ctx: JobContext): Promise<void> => {
    await runInWorker(options, payload, { attempt: ctx.attempt, jobId: ctx.jobId, queue: ctx.queue }, name)
  }
}
