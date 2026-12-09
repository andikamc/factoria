import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { createContainer } from '@factoria-js/core'
import { runAsTenant } from '../src/index.ts'
import type { Tenant } from '../src/index.ts'

const TENANTS: Readonly<Record<string, Tenant>> = { acme: { id: 'acme' } }
const lookup = (id: string): Tenant | undefined => TENANTS[id]

describe('tenant context disposal', () => {
  it('disposes a disposable transient resolved inside runAsTenant when the work finishes', async () => {
    const log: string[] = []
    class Connection {
      dispose(): void {
        log.push('disposed')
      }
    }
    const container = createContainer().transient(Connection)
    const result = await runAsTenant('acme', lookup, () => {
      container.make(Connection)
      log.push('worked')
      return 'done'
    })
    assert.equal(result, 'done')
    assert.deepEqual(log, ['worked', 'disposed'])
  })

  it('disposes the transient when the work throws, and rethrows the work error', async () => {
    const log: string[] = []
    class Connection {
      dispose(): void {
        log.push('disposed')
      }
    }
    const container = createContainer().transient(Connection)
    await assert.rejects(
      () =>
        runAsTenant('acme', lookup, () => {
          container.make(Connection)
          throw new Error('work failed')
        }),
      { message: 'work failed' },
    )
    assert.deepEqual(log, ['disposed'])
  })

  it('does not fail the work when a disposer throws', async () => {
    class Connection {
      dispose(): void {
        throw new Error('cannot close')
      }
    }
    const container = createContainer().transient(Connection)
    const result = await runAsTenant('acme', lookup, () => {
      container.make(Connection)
      return 'done'
    })
    assert.equal(result, 'done')
  })
})
