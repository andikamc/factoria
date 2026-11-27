import assert from 'node:assert/strict'
import type { DispatchOptions, FakeQueue, Job, QueueStats } from './contracts.ts'

type Recorded = { readonly job: Job<never>; readonly payload: unknown; readonly options: DispatchOptions }

const nameOf = (job: { readonly name: string } | string): string => (typeof job === 'string' ? job : job.name)

/** A queue that records dispatches and runs nothing. Use it in tests: `queue.assertDispatched(job)`. */
export function fake(): FakeQueue {
  const dispatched: Recorded[] = []
  return {
    get dispatched() {
      return dispatched
    },
    register: () => {},
    dispatch<P>(job: Job<P>, payload: P, options: DispatchOptions = {}): Promise<void> {
      dispatched.push({ job: job as unknown as Job<never>, payload, options })
      return Promise.resolve()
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
