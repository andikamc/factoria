import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createContainer, createLogger, isFactoriaError } from '@factoria-js/core'
import { createQueue, defineJob } from '../src/index.ts'

const silent = createLogger({ destination: { write: () => {} } })

describe('job context disposal', () => {
  it('disposes a disposable transient resolved inside a job when the job finishes', async () => {
    const log: string[] = []
    class Connection {
      dispose(): void {
        log.push('disposed')
      }
    }
    const container = createContainer().transient(Connection)
    const queue = createQueue({ driver: 'sync', container, logger: silent })
    const job = defineJob<void>({
      name: 'uses-connection',
      retries: 0,
      handler: () => {
        container.make(Connection)
        log.push('handled')
      },
    })
    await queue.dispatch(job, undefined)
    assert.deepEqual(log, ['handled', 'disposed'])
  })

  it('disposes the transient when the job fails, and still reports the failure', async () => {
    const log: string[] = []
    class Connection {
      dispose(): void {
        log.push('disposed')
      }
    }
    const container = createContainer().transient(Connection)
    const queue = createQueue({ driver: 'sync', container, logger: silent })
    const job = defineJob<void>({
      name: 'fails-after-connect',
      retries: 0,
      handler: () => {
        container.make(Connection)
        throw new Error('boom')
      },
    })
    await assert.rejects(() => queue.dispatch(job, undefined), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E100')
    assert.deepEqual(log, ['disposed'])
  })

  it('does not fail a successful job when a disposer throws', async () => {
    class Connection {
      dispose(): void {
        throw new Error('cannot close')
      }
    }
    const container = createContainer().transient(Connection)
    const queue = createQueue({ driver: 'sync', container, logger: silent })
    let ran = false
    const job = defineJob<void>({
      name: 'disposer-fails',
      retries: 0,
      handler: () => {
        container.make(Connection)
        ran = true
      },
    })
    await queue.dispatch(job, undefined)
    assert.equal(ran, true)
  })
})
