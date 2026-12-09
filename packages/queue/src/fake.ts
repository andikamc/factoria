import assert from 'node:assert/strict'
import { createLogger } from '@factoria-js/core'
import type { DispatchOptions, DispatchResult, FakeQueue, Job, JobContext, QueueStats } from './contracts.ts'

type Recorded = { readonly job: Job<never>; payload: unknown; readonly options: DispatchOptions }

const nameOf = (job: { readonly name: string } | string): string => (typeof job === 'string' ? job : job.name)

/** A callback as the fake records it: the job cast to the queue's internal type, and its payload (null when none). */
function fakeCallback(value: { readonly job: Job<never>; readonly payload?: unknown } | undefined): { readonly job: Job<never>; readonly payload: unknown } | undefined {
  return value === undefined ? undefined : { job: value.job as unknown as Job<never>, payload: value.payload ?? null }
}

/** The context a fake `run()` gives each handler: attempt 1, no job row, and a signal that is never aborted. */
function fakeContext(job: Job<never>): JobContext {
  return { attempt: 1, jobId: null, queue: job.queue, signal: new AbortController().signal, logger: createLogger() }
}

/** A queue that records dispatches and runs nothing. Use it in tests: `queue.assertDispatched(job)`. */
export function fake(): FakeQueue {
  const dispatched: Recorded[] = []
  // Pending `unique` and `debounce` keys, so duplicates and debounced dispatches behave like the database driver.
  const pending = new Map<string, Recorded>()
  // Recorded chains and batches, run in order by `run()`.
  const chains: { readonly steps: readonly { readonly job: Job<never>; readonly payload: unknown }[]; readonly catch?: { readonly job: Job<never>; readonly payload: unknown } }[] = []
  const batches: { readonly id: string; readonly steps: readonly { readonly job: Job<never>; readonly payload: unknown }[]; readonly name?: string; readonly then?: { readonly job: Job<never>; readonly payload: unknown }; readonly catch?: { readonly job: Job<never>; readonly payload: unknown }; readonly finally?: { readonly job: Job<never>; readonly payload: unknown }; readonly allowFailures?: boolean }[] = []
  return {
    get dispatched() {
      return dispatched
    },
    register: () => {},
    dispatch<P>(job: Job<P>, payload: P, options: DispatchOptions = {}): Promise<DispatchResult> {
      const key = options.unique?.key
      if (key !== undefined && pending.has(`unique:${key}`)) return Promise.resolve({ dispatched: false, reason: 'duplicate' })
      const debounceKey = options.debounce?.key
      if (debounceKey !== undefined) {
        const entry = pending.get(`debounce:${debounceKey}`)
        if (entry !== undefined) {
          // The pending job takes the new payload, like the database driver's debounce update.
          entry.payload = payload
          return Promise.resolve({ dispatched: true, reason: 'debounced' })
        }
      }
      const record: Recorded = { job: job as unknown as Job<never>, payload, options }
      dispatched.push(record)
      if (key !== undefined) pending.set(`unique:${key}`, record)
      if (debounceKey !== undefined) pending.set(`debounce:${debounceKey}`, record)
      return Promise.resolve({ dispatched: true })
    },
    chain(steps, chainOptions = {}) {
      if (steps.length === 0) return Promise.reject(new Error('A chain needs at least one step.'))
      chains.push({ steps: steps.map((step) => ({ job: step.job as unknown as Job<never>, payload: step.payload ?? null })), catch: chainOptions.catch === undefined ? undefined : { job: chainOptions.catch.job as unknown as Job<never>, payload: chainOptions.catch.payload ?? null } })
      return Promise.resolve({ dispatched: true })
    },
    batch(steps, batchOptions = {}) {
      if (steps.length === 0) return Promise.reject(new Error('A batch needs at least one step.'))
      const id = `fake-batch-${batches.length + 1}`
      // The public option is named `then`, as the brief requires, so this record carries a `then` key on purpose.
      // oxlint-disable-next-line unicorn/no-thenable
      batches.push({ id, steps: steps.map((step) => ({ job: step.job as unknown as Job<never>, payload: step.payload ?? null })), name: batchOptions.name, then: fakeCallback(batchOptions.then), catch: fakeCallback(batchOptions.catch), finally: fakeCallback(batchOptions.finally), allowFailures: batchOptions.allowFailures })
      return Promise.resolve({ id, total: steps.length })
    },
    async run() {
      // Chains first, in the order they were dispatched; each step runs, then the next. A failure is not simulated:
      // the fake runs every step, so tests that need a failing step use the real driver.
      for (const chain of chains.splice(0)) {
        for (const step of chain.steps) await step.job.handler(step.payload as never, fakeContext(step.job))
      }
      // Batches: every job runs, then `then` (when allowed) and `finally`, each once.
      for (const batch of batches.splice(0)) {
        for (const step of batch.steps) await step.job.handler(step.payload as never, fakeContext(step.job))
        if (batch.then !== undefined) await batch.then.job.handler(batch.then.payload as never, fakeContext(batch.then.job))
        if (batch.finally !== undefined) await batch.finally.job.handler(batch.finally.payload as never, fakeContext(batch.finally.job))
      }
    },
    assertChained(names) {
      const found = chains.find((chain) => chain.steps.length === names.length && chain.steps.every((step, index) => step.job.name === names[index]))
      assert.ok(found !== undefined, `Expected a chain of [${names.join(', ')}], but none was dispatched with those steps.`)
    },
    assertBatched(predicate) {
      const matches = batches.filter((batch) => predicate === undefined || predicate({ total: batch.steps.length, name: batch.name }))
      assert.ok(matches.length > 0, `Expected a batch to be dispatched, but none matched (dispatched batches: ${batches.length}).`)
    },
    work: () => Promise.resolve({ processed: 0, failed: 0 }),
    failed: () => Promise.resolve([]),
    retry: () => Promise.resolve(0),
    size: () => Promise.resolve(dispatched.length),
    stats(queue?: string): Promise<QueueStats> {
      const matching = queue === undefined ? dispatched : dispatched.filter((entry) => (entry.options.queue ?? entry.job.queue) === queue)
      const delayed = matching.filter((entry) => (entry.options.delayMs ?? 0) > 0).length
      return Promise.resolve({ waiting: matching.length - delayed, delayed, running: 0, failed: 0 })
    },
    cancel: () => Promise.resolve(false),
    assertDispatched<P = unknown>(job: Job<P> | string, predicate?: (payload: P) => boolean) {
      const name = nameOf(job)
      const matches = dispatched.filter((entry) => entry.job.name === name && (predicate === undefined || predicate(entry.payload as P)))
      assert.ok(matches.length > 0, `Expected job "${name}" to be dispatched, but it was not (dispatched: ${dispatched.map((entry) => entry.job.name).join(', ') || 'none'}).`)
    },
    assertNotDispatched(job) {
      const name = nameOf(job)
      assert.ok(!dispatched.some((entry) => entry.job.name === name), `Expected job "${name}" not to be dispatched, but it was.`)
    },
    assertNothingDispatched() {
      assert.equal(dispatched.length, 0, `Expected no jobs to be dispatched, but ${dispatched.length} were.`)
    },
  }
}
