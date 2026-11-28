import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { isFactoriaError } from '@factoria-js/core'
import { createCacheManager, createRedisStore, createRespClient, defineCacheConfig, redisStore } from '../src/index.ts'
import type { CacheStore } from '../src/index.ts'

const run = promisify(execFile)

/** The store contract, run against any Redis-protocol server. */
function storeContract(label: string, url: () => string): void {
  describe(`redis store contract (${label})`, () => {
    let store: CacheStore
    before(async () => {
      store = createRedisStore({ url: url(), prefix: `t${process.pid}:` })
      await store.flush()
    })
    after(async () => {
      await store.flush()
      await store.close?.()
    })

    it('round-trips JSON values and forgets keys', async () => {
      await store.put('a', { n: 1, list: ['x'] })
      assert.deepEqual(await store.get('a'), { n: 1, list: ['x'] })
      assert.equal(await store.forget('a'), true)
      assert.equal(await store.forget('a'), false)
      assert.equal(await store.get('a'), undefined)
    })

    it('expires values after their ttl', async () => {
      await store.put('ttl', 'v', 50)
      assert.equal(await store.get('ttl'), 'v')
      await sleep(120)
      assert.equal(await store.get('ttl'), undefined)
    })

    it('add() is put-if-absent', async () => {
      assert.equal(await store.add('once', 1), true)
      assert.equal(await store.add('once', 2), false)
      assert.equal(await store.get('once'), 1)
    })

    it('increment() is atomic and keeps the window of the first increment', async () => {
      const results = await Promise.all(Array.from({ length: 20 }, () => store.increment('rpm', 1, 150)))
      assert.deepEqual(results.toSorted((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1))
      await sleep(60)
      assert.equal(await store.increment('rpm', 5, 10_000), 25, 'a later ttl does not extend the window')
      await sleep(140)
      assert.equal(await store.get('rpm'), undefined)
    })

    it('forgetIfEquals() deletes only the matching value', async () => {
      await store.put('lock', 'owner-1')
      assert.equal(await store.forgetIfEquals('lock', 'owner-2'), false)
      assert.equal(await store.forgetIfEquals('lock', 'owner-1'), true)
    })

    it('flush() with a prefix leaves other keys alone', async () => {
      const other = createRedisStore({ url: url(), prefix: `other${process.pid}:` })
      try {
        await other.put('keep', 1)
        await store.put('drop', 1)
        await store.flush()
        assert.equal(await store.get('drop'), undefined)
        assert.equal(await other.get('keep'), 1)
      } finally {
        await other.flush()
        await other.close?.()
      }
    })

    it('backs cache locks through the manager', async () => {
      const manager = createCacheManager(defineCacheConfig({ default: 'redis', stores: { redis: redisStore({ url: url(), prefix: `lock${process.pid}:` }) } }))
      const lock = manager.lock('refresh', 5_000)
      assert.equal(await lock.acquire(), true)
      assert.equal(await manager.lock('refresh', 5_000).acquire(), false)
      assert.equal(await lock.release(), true)
      await manager.store().close?.()
    })
  })
}

describe('RESP client', () => {
  it('rejects an unsupported scheme with FCT_E097', () => {
    assert.throws(() => createRespClient({ url: 'http://127.0.0.1:6379' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E097')
  })

  it('closes the socket and hides the password when AUTH is rejected', async () => {
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('data', () => socket.write('-WRONGPASS invalid username-password pair\r\n'))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const client = createRespClient({ url: `redis://:s3cret@127.0.0.1:${port}` })
      await assert.rejects(client.command(['PING']), (error: unknown) => {
        assert.ok(isFactoriaError(error) && error.code === 'FCT_E097')
        assert.doesNotMatch(String((error as Error).message), /s3cret/)
        return true
      })
      await sleep(50)
      assert.equal(sockets.size, 0, 'the half-open connection was closed')
    } finally {
      server.close()
    }
  })
})

const dockerUp = await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 }).then(() => true, () => false)
if (!dockerUp || process.env.FCT_DOCKER === '0') {
  describe('redis store against a real server', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  for (const [label, image, scheme] of [['redis', 'redis:7-alpine', 'redis'], ['valkey', 'valkey/valkey:8-alpine', 'valkey']] as const) {
    let container = ''
    let url = ''
    describe(`${label} server`, () => {
      before(async () => {
        const { stdout } = await run('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::6379', image], { timeout: 180_000 })
        container = stdout.trim()
        const { stdout: mapped } = await run('docker', ['port', container, '6379/tcp'])
        const port = (mapped.trim().split('\n')[0] ?? '').split(':').pop()
        url = `${scheme}://127.0.0.1:${port}`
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
      storeContract(label, () => url)
    })
  }
}
