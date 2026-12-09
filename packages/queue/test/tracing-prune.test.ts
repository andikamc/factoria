import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { setTracePropagator, tracingChannels, traceCarrier } from '@factoria-js/core'
import type { TracePropagator } from '@factoria-js/core'
import { createQueue, createQueueFeatureTables, createQueueTables, databaseQueueDriver, defineJob, fake } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-queue-trace-'))
const managers: DatabaseManager[] = []
const openFile = (name: string): DatabaseManager => {
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, name) }) } }))
  managers.push(manager)
  return manager
}
after(async () => {
  setTracePropagator(undefined)
  for (const manager of managers) await manager.close()
  rmSync(dir, { recursive: true, force: true })
})

/** A propagator that carries one fixed trace header and records the parent it was run under. */
function fakePropagator(): TracePropagator & { readonly seen: Record<string, string>[] } {
  const seen: Record<string, string>[] = []
  let active: Record<string, string> | undefined
  return {
    seen,
    inject: () => ({ traceparent: '00-abc-def-01' }),
    run<T>(carrier: Readonly<Record<string, string>>, fn: () => T): T {
      active = { ...carrier }
      seen.push(active)
      try {
        return fn()
      } finally {
        active = undefined
      }
    },
  }
}

describe('trace propagation', () => {
  it('a job dispatched inside a trace runs with that trace as its parent', async () => {
    const propagator = fakePropagator()
    setTracePropagator(propagator)
    const manager = openFile('trace.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const seenInHandler: (Record<string, string> | undefined)[] = []
    const job = defineJob<number>({ name: 'traced', handler: () => { seenInHandler.push(traceCarrier()) } })
    await queue.dispatch(job, 1)
    await queue.work({ once: true })
    // The worker restored the dispatcher's carrier before the handler ran.
    assert.deepEqual(propagator.seen.at(-1), { traceparent: '00-abc-def-01' })
    assert.equal(seenInHandler.length, 1)
  })
})

describe('jobProcess channel', () => {
  it('publishes the job, queue, id and attempt around the handler', async () => {
    const manager = openFile('channel.sqlite')
    await createQueueTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const job = defineJob<number>({ name: 'chan', handler: () => {} })
    const contexts: Record<string, unknown>[] = []
    const subscriber = { start(ctx: Record<string, unknown>) { contexts.push(ctx) }, end() {}, asyncStart() {}, asyncEnd() {}, error() {} }
    tracingChannels.jobProcess.subscribe(subscriber as never)
    try {
      await queue.dispatch(job, 1)
      await queue.work({ once: true })
    } finally {
      tracingChannels.jobProcess.unsubscribe(subscriber as never)
    }
    assert.equal(contexts.length, 1)
    assert.deepEqual({ job: contexts[0]?.job, queue: contexts[0]?.queue, attempt: contexts[0]?.attempt }, { job: 'chan', queue: 'default', attempt: 1 })
    assert.ok('id' in (contexts[0] ?? {}))
  })
})

describe('queue:prune command', () => {
  it('reports the rows removed, and fails clearly when the queue has no prune', async () => {
    const { createQueueCommands } = await import('../src/commands.ts')
    const manager = openFile('prune.sqlite')
    await createQueueTables(manager)
    await createQueueFeatureTables(manager)
    const driver = databaseQueueDriver({ database: () => manager, features: true, keepCompleted: true, visibilityMs: 60_000 })
    const queue = createQueue({ driver })
    const [prune] = createQueueCommands(() => queue).filter((command) => command.name === 'queue:prune')
    assert.ok(prune !== undefined)
    const lines: string[] = []
    const output = { line: (text?: string) => { lines.push(text ?? '') }, table() {}, success: (text: string) => { lines.push(text) }, warn() {}, error: (text: string) => { lines.push(text) }, result() {} }
    const code = await prune.definition.run({ flags: { 'older-than': 1000 }, args: {}, output, app: async () => ({}) as never })
    assert.equal(code, 0)
    assert.ok(lines.some((line) => line.includes('Deleted 0 history row')))

    const plain = createQueue({ driver: 'sync' })
    const [noPrune] = createQueueCommands(() => plain).filter((command) => command.name === 'queue:prune')
    const errors: string[] = []
    const failing = { ...output, error: (text: string) => { errors.push(text) } }
    assert.equal(await noPrune?.definition.run({ flags: {}, args: {}, output: failing, app: async () => ({}) as never }), 1)
    assert.ok(errors[0]?.includes('FCT_E144'))
  })
})

describe('fake unique and debounce', () => {
  it('drops a duplicate while pending, and debounce replaces the pending payload', async () => {
    const queue = fake()
    const job = defineJob<{ v: number }>({ name: 'fk', handler: () => {} })
    const first = await queue.dispatch(job, { v: 1 }, { unique: { key: 'k' } })
    const second = await queue.dispatch(job, { v: 2 }, { unique: { key: 'k' } })
    assert.deepEqual(first, { dispatched: true })
    assert.deepEqual(second, { dispatched: false, reason: 'duplicate' })
    assert.equal(queue.dispatched.length, 1)

    await queue.dispatch(job, { v: 1 }, { debounce: { key: 'd', ms: 100 } })
    const debounced = await queue.dispatch(job, { v: 9 }, { debounce: { key: 'd', ms: 100 } })
    assert.deepEqual(debounced, { dispatched: true, reason: 'debounced' })
    assert.deepEqual(queue.dispatched.at(-1)?.payload, { v: 9 })
    assert.equal(queue.dispatched.length, 2)
  })
})
