import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'
import { createQueue, createQueueTables, databaseQueueDriver, defineJob, queue as queuePlugin, runWorker } from '../src/index.ts'
import type { Queue } from '../src/index.ts'

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const dir = mkdtempSync(join(tmpdir(), 'fct-run-worker-'))
const managers: DatabaseManager[] = []
after(async () => {
  for (const manager of managers) await manager.close()
  rmSync(dir, { recursive: true, force: true })
})

async function setup(name: string, seen: number[]) {
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, `${name}.sqlite`) }) } }))
  managers.push(manager)
  await createQueueTables(manager)
  const job = defineJob<{ n: number }>({ name: `${name}.job`, handler: (payload) => { seen.push(payload.n) } })
  const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
  return createTestApp({ plugins: [queuePlugin({ driver, jobs: [job as never] })] })
}

describe('runWorker', () => {
  it('aborting the signal stops the worker, resolves 0 and shuts the app down', async () => {
    const test = await setup('abort', [])
    const controller = new AbortController()
    const result = runWorker(test.app, { pollMs: 10, signal: controller.signal })
    controller.abort()
    assert.equal(await result, 0)
    assert.equal(test.hooks.count('app:terminating'), 1)
    assert.equal(test.app.state, 'terminated')
  })

  it('processes a job dispatched before the abort', async () => {
    const seen: number[] = []
    const test = await setup('process', seen)
    const controller = new AbortController()
    const job = defineJob<{ n: number }>({ name: 'process.job', handler: (payload) => { seen.push(payload.n) } })
    await test.app.container.make('queue').dispatch(job, { n: 5 })
    const result = runWorker(test.app, { pollMs: 10, signal: controller.signal })
    await waitFor(() => seen.length === 1, 'the worker to process the job')
    controller.abort()
    assert.equal(await result, 0)
    assert.deepEqual(seen, [5])
  })

  it('a crash in work() resolves 1 and reports the error to onError', async () => {
    const test = await setup('crash', [])
    const crash = new Error('loop crashed')
    const broken: Queue = { ...createQueue({ driver: 'sync' }), work: () => Promise.reject(crash) }
    test.swap('queue', () => broken)
    const reported: unknown[] = []
    const result = await runWorker(test.app, { onError: (error) => void reported.push(error) })
    assert.equal(result, 1)
    assert.deepEqual(reported, [crash])
    assert.equal(test.hooks.count('app:terminating'), 1)
  })

  it('removes its SIGTERM and SIGINT listeners on return', async () => {
    const test = await setup('listeners', [])
    const termBefore = process.listenerCount('SIGTERM')
    const intBefore = process.listenerCount('SIGINT')
    const controller = new AbortController()
    const result = runWorker(test.app, { pollMs: 10, signal: controller.signal })
    assert.equal(process.listenerCount('SIGTERM'), termBefore + 1)
    assert.equal(process.listenerCount('SIGINT'), intBefore + 1)
    controller.abort()
    assert.equal(await result, 0)
    assert.equal(process.listenerCount('SIGTERM'), termBefore)
    assert.equal(process.listenerCount('SIGINT'), intBefore)
  })
})
