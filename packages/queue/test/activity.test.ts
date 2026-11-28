import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLogger } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'
import { loggedJob } from '../src/index.ts'
import type { JobContext } from '../src/index.ts'

interface Line {
  readonly level: string
  readonly msg: string
  readonly [key: string]: unknown
}

function capture(): { readonly lines: Line[]; readonly logger: Logger } {
  const lines: Line[] = []
  const logger = createLogger({ level: 'debug', destination: { write: (line) => lines.push(JSON.parse(line) as Line) } })
  return { lines, logger }
}

const ctx = (attempt = 1): JobContext => ({
  attempt,
  jobId: 42,
  queue: 'mail',
  signal: new AbortController().signal,
  logger: createLogger({ level: 'silent' }),
})

describe('loggedJob', () => {
  it('logs Job started and Job finished with job, jobId, queue, attempt and duration, never the payload', async () => {
    const { lines, logger } = capture()
    const handler = loggedJob(async () => undefined, { name: 'send-invoice', logger })
    await handler({ invoice: 'INV-1', card: '4111-secret' }, ctx())
    assert.deepEqual(
      lines.map((line) => line.msg),
      ['Job started', 'Job finished'],
    )
    const [started, finished] = lines as [Line, Line]
    assert.deepEqual({ job: started.job, jobId: started.jobId, queue: started.queue, attempt: started.attempt }, { job: 'send-invoice', jobId: 42, queue: 'mail', attempt: 1 })
    assert.equal(finished.job, 'send-invoice')
    assert.equal(finished.attempt, 1)
    assert.equal(typeof finished.ms, 'number')
    assert.ok(!JSON.stringify(lines).includes('4111-secret'))
    assert.ok(!JSON.stringify(lines).includes('INV-1'))
  })

  it('passes the result through unchanged', async () => {
    const { logger } = capture()
    const handler = loggedJob(async () => undefined, { name: 'x', logger })
    assert.equal(await handler({}, ctx()), undefined)
    const returns = loggedJob((_payload: { n: number }) => { return undefined }, { name: 'y', logger })
    assert.equal(await returns({ n: 1 }, ctx()), undefined)
  })

  it('passes the handler error through unchanged and logs no Job finished', async () => {
    const { lines, logger } = capture()
    const failure = new Error('smtp down')
    const handler = loggedJob(async () => {
      throw failure
    }, { name: 'send-mail', logger })
    let thrown: unknown
    try {
      await handler({}, ctx(2))
    } catch (error) {
      thrown = error
    }
    assert.equal(thrown, failure)
    assert.deepEqual(lines.map((line) => line.msg), ['Job started', 'Job failed'])
  })

  it('a logger that throws never fails the job', async () => {
    const broken = {
      info: () => {
        throw new Error('sink full')
      },
    } as unknown as Logger
    let ran = false
    const handler = loggedJob(async () => {
      ran = true
    }, { name: 'resilient', logger: broken })
    await handler({}, ctx())
    assert.equal(ran, true)
  })

  it('merges fields from the payload into both lines, and never overrides the reserved keys', async () => {
    const { lines, logger } = capture()
    const handler = loggedJob(async () => undefined, {
      name: 'send-invoice',
      logger,
      fields: (payload: { invoice: string }) => ({ invoice: payload.invoice, job: 'hijacked', attempt: 99 }),
    })
    await handler({ invoice: 'INV-1' }, ctx(2))
    const [started, finished] = lines as [Line, Line]
    assert.equal(started.invoice, 'INV-1')
    assert.equal(finished.invoice, 'INV-1')
    assert.equal(started.job, 'send-invoice')
    assert.equal(finished.attempt, 2)
  })

  it('a fields function that throws never fails the job: the line is logged without the extra fields', async () => {
    const { lines, logger } = capture()
    let ran = false
    const handler = loggedJob(async () => {
      ran = true
    }, {
      name: 'picky',
      logger,
      fields: () => {
        throw new Error('bad field')
      },
    })
    await handler({}, ctx())
    assert.equal(ran, true)
    assert.deepEqual(lines.map((line) => line.msg), ['Job started', 'Job finished'])
    assert.equal(lines[0]?.job, 'picky')
  })

  it('logs a failed attempt once at warn level with the error, then rethrows the same error', async () => {
    const { lines, logger } = capture()
    const failure = new Error('smtp down')
    const handler = loggedJob(async () => {
      throw failure
    }, { name: 'send-mail', logger })
    let thrown: unknown
    try {
      await handler({}, ctx(2))
    } catch (error) {
      thrown = error
    }
    assert.equal(thrown, failure)
    assert.deepEqual(lines.map((line) => line.msg), ['Job started', 'Job failed'])
    const failed = lines[1] as Line
    assert.equal(failed.level, 'warn')
    assert.deepEqual(
      { job: failed.job, jobId: failed.jobId, attempt: failed.attempt, error: failed.error },
      { job: 'send-mail', jobId: 42, attempt: 2, error: { name: 'Error', message: 'smtp down' } },
    )
    assert.equal(typeof failed.ms, 'number')
  })
})
