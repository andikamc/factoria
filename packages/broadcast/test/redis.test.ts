import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { after, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createRespClient } from '@factoria-js/cache'
import { createBroadcaster } from '../src/index.ts'
import type { BroadcastMessage } from '../src/index.ts'
import { redisBroadcast } from '../src/redis.ts'

const run = promisify(execFile)

async function waitFor(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(10)
  }
}

describe('redisBroadcast options', () => {
  it('validates history', () => {
    assert.throws(() => redisBroadcast({ history: 0 }), RangeError)
  })
})

const dockerUp = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 }).then(() => true, () => false)
if (!dockerUp || process.env.FCT_DOCKER === '0') {
  describe('redisBroadcast against a real server', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  describe('redisBroadcast against a real server', () => {
    let container = ''
    let url = ''
    before(async () => {
      const { stdout } = await run('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::6379', 'valkey/valkey:8-alpine'], { timeout: 180_000 })
      container = stdout.trim()
      const { stdout: mapped } = await run('docker', ['port', container, '6379/tcp'])
      url = `valkey://127.0.0.1:${(mapped.trim().split('\n')[0] ?? '').split(':').pop()}`
      const probe = createRespClient({ url })
      for (let attempt = 0; ; attempt++) {
        try {
          await probe.command(['PING'])
          break
        } catch (error) {
          if (attempt > 50) throw error
          await sleep(200)
        }
      }
      await probe.close()
    }, { timeout: 200_000 })
    after(async () => {
      if (container !== '') await run('docker', ['rm', '-f', container]).catch(() => {})
    })

    it('fans a message out to every instance, with ids shared across instances', async () => {
      const prefix = `t${process.pid}:`
      const a = redisBroadcast({ url, prefix })
      const b = redisBroadcast({ url, prefix })
      const seenA: BroadcastMessage[] = []
      const seenB: BroadcastMessage[] = []
      try {
        await a.start((message) => seenA.push(message))
        await b.start((message) => seenB.push(message))
        await a.publish('room', 'chat', { text: 'from a' })
        await b.publish('room', 'chat', { text: 'from b' })
        await waitFor(() => seenA.length === 2 && seenB.length === 2, 'both messages on both instances')
        assert.deepEqual(seenA, seenB)
        assert.deepEqual(seenA.map((m) => m.payload), [{ text: 'from a' }, { text: 'from b' }])
        assert.ok((seenA[1]?.id ?? 0) > (seenA[0]?.id ?? 0))
      } finally {
        await a.stop()
        await b.stop()
      }
    })

    it('since() resumes per channel and keeps only the last `history` messages', async () => {
      const driver = redisBroadcast({ url, prefix: `h${process.pid}:`, history: 3 })
      try {
        for (let n = 1; n <= 5; n++) await driver.publish('room', 'tick', n)
        await driver.publish('other', 'tick', 'x')
        const all = await driver.since('room', 0)
        assert.deepEqual(all.map((m) => m.payload), [3, 4, 5])
        const tail = await driver.since('room', all[0]?.id ?? 0)
        assert.deepEqual(tail.map((m) => m.payload), [4, 5])
      } finally {
        await driver.stop()
      }
    })

    it('drives a broadcaster: a subscriber on one node hears a publish on another', async () => {
      const prefix = `b${process.pid}:`
      const nodeA = createBroadcaster(redisBroadcast({ url, prefix }))
      const nodeB = createBroadcaster(redisBroadcast({ url, prefix }))
      await nodeA.start()
      await nodeB.start()
      const heard: unknown[] = []
      const unsubscribe = nodeB.subscribe('orders', (message) => heard.push(message.payload))
      try {
        await nodeA.publish('orders', 'created', { id: 7 })
        await waitFor(() => heard.length === 1, 'the cross-node message')
        assert.deepEqual(heard, [{ id: 7 }])
      } finally {
        unsubscribe()
        await nodeA.stop()
        await nodeB.stop()
      }
    })
  })
}
