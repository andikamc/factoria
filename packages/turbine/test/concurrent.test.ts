import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { concurrently } from '../src/index.ts'

const TASKS = new URL('./fixtures/tasks.ts', import.meta.url)

describe('concurrently', () => {
  it('returns results in input order even when tasks finish out of order', async () => {
    const results = await concurrently<number>(
      Array.from({ length: 8 }, (_, index) => ({ module: TASKS, export: 'double', args: [index + 1] })),
      { maxThreads: 4 },
    )
    assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14, 16])
  })

  it('never runs more threads at once than maxThreads', async () => {
    const shared = new Int32Array(new SharedArrayBuffer(8))
    const peaks = await concurrently<number>(
      Array.from({ length: 6 }, () => ({ module: TASKS, export: 'track', args: [shared] })),
      { maxThreads: 2 },
    )
    assert.ok(Math.max(...peaks) <= 2, `peak concurrency was ${Math.max(...peaks)}`)
    assert.ok(Math.max(...peaks) === 2, 'the pool should have used both threads')
  })

  it('rejects with FCT_E172 and the failing index when one task throws', async () => {
    await assert.rejects(
      concurrently([
        { module: TASKS, export: 'failOn', args: [1, 99] },
        { module: TASKS, export: 'failOn', args: [2, 2] },
        { module: TASKS, export: 'failOn', args: [3, 99] },
      ]),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E172' && (error.meta as { index?: number }).index === 1,
    )
  })

  it('terminates the remaining tasks and rejects with FCT_E172 on timeout', async () => {
    await assert.rejects(
      concurrently([{ module: TASKS, export: 'hang' }], { timeoutMs: 200 }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E172',
    )
  })

  it('reuses worker threads across tasks and across calls', async () => {
    const first = await concurrently<number>(
      Array.from({ length: 6 }, () => ({ module: TASKS, export: 'threadId' })),
      { maxThreads: 2 },
    )
    assert.ok(new Set(first).size <= 2, `six tasks on two threads used ${new Set(first).size} threads`)
    const second = await concurrently<number>([{ module: TASKS, export: 'threadId' }], { maxThreads: 2 })
    assert.ok(first.includes(second[0]!), 'a later call should reuse a pooled thread')
  })

  it('a crashed worker fails its task with FCT_E172 and does not join the pool again', async () => {
    await assert.rejects(
      concurrently([{ module: TASKS, export: 'crash' }]),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E172',
    )
    const after = await concurrently<number>([{ module: TASKS, export: 'threadId' }])
    assert.equal(typeof after[0], 'number')
  })

  it('refuses more than 1024 tasks with FCT_E168', async () => {
    const tasks = Array.from({ length: 1025 }, () => ({ module: TASKS, export: 'double', args: [1] }))
    await assert.rejects(
      concurrently(tasks),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E168',
    )
  })
})
