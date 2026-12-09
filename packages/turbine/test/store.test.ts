import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { isFactoriaError } from '@factoria-js/core'
import type { StoreConfig } from '@factoria-js/cache'
import { startTurbine, turbineStore } from '../src/index.ts'
import { createPrimaryStore } from '../src/store.ts'
import type { TurbineHandle, TurbineOptions } from '../src/index.ts'

const STORE_SERVER = fileURLToPath(new URL('./fixtures/store-server.mjs', import.meta.url))

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })
}

function get(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path, agent: false }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
      })
      response.on('end', () => resolve(body.trim()))
      response.on('error', reject)
    })
    request.on('error', reject)
  })
}

async function startStoreApp(): Promise<{ handle: TurbineHandle; port: number; dir: string }> {
  const port = await freePort()
  const dir = mkdtempSync(join(tmpdir(), 'turbine-store-'))
  const options: TurbineOptions = {
    entry: STORE_SERVER,
    workers: 3,
    env: { PORT: String(port) },
    stateFile: join(dir, 'turbine.json'),
    signals: false,
    drainTimeoutMs: 2000,
  }
  const handle = await startTurbine(options)
  return { handle, port, dir }
}

describe('turbineStore across cluster workers', { concurrency: false }, () => {
  it('increments atomically across three workers: 30 sequential requests answer 1..30', async () => {
    const { handle, port, dir } = await startStoreApp()
    try {
      const answers: number[] = []
      for (let i = 0; i < 30; i++) answers.push(Number(await get(port, '/inc')))
      assert.deepEqual(answers, Array.from({ length: 30 }, (_, index) => index + 1))
    } finally {
      await handle.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the counter across a rolling reload', async () => {
    const { handle, port, dir } = await startStoreApp()
    try {
      for (let i = 0; i < 5; i++) await get(port, '/inc')
      await handle.reload()
      assert.equal(Number(await get(port, '/inc')), 6)
    } finally {
      await handle.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('createPrimaryStore clone option', () => {
  it('copies values by default, so a stored object cannot be changed from outside', () => {
    const primary = createPrimaryStore(10)
    const value = { n: 1 }
    primary.handle({ turbine: 'store', id: 1, op: 'put', key: 'a', value })
    value.n = 2
    assert.deepEqual(primary.handle({ turbine: 'store', id: 2, op: 'get', key: 'a' }), { n: 1 })
  })

  it('keeps the value as given with clone false, the IPC path where the channel already copied it', () => {
    const primary = createPrimaryStore(10, { clone: false })
    const value = { n: 1 }
    primary.handle({ turbine: 'store', id: 1, op: 'put', key: 'a', value })
    assert.equal(primary.handle({ turbine: 'store', id: 2, op: 'get', key: 'a' }), value)
  })
})

describe('turbineStore outside Turbine', () => {
  it('localStore still isolates a stored object from later mutation', async () => {
    const store = turbineStore().create(() => undefined as never)
    const value = { list: [1] }
    await store.put('k', value)
    value.list.push(2)
    assert.deepEqual(await store.get('k'), { list: [1] })
  })

  it('uses an in-process memory store with the same semantics by default', async () => {
    const store = turbineStore().create(() => {
      throw new Error('no resolver expected')
    })
    await store.put('a', { n: 1 })
    assert.deepEqual(await store.get('a'), { n: 1 })
    assert.equal(await store.increment('count'), 1)
    assert.equal(await store.increment('count', 4), 5)
    assert.equal(await store.add('a', 'x'), false)
    assert.equal(await store.add('fresh', 'x'), true)
    assert.equal(await store.forgetIfEquals('fresh', 'nope'), false)
    assert.equal(await store.forgetIfEquals('fresh', 'x'), true)
    await store.flush()
    assert.equal(await store.get('a'), undefined)
  })

  it('throws FCT_E171 at create time with fallback "error"', () => {
    assert.throws(
      () => turbineStore({ fallback: 'error' }).create(() => undefined as never),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E171',
    )
  })

  it('expires a ttl in the memory fallback', async () => {
    const store = turbineStore().create(() => undefined as never)
    await store.put('short', 'value', 20)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(await store.get('short'), undefined)
  })
})

describe('turbineStore structure and failures', () => {
  it('is assignable to @factoria-js/cache StoreConfig (type-level)', () => {
    const config: StoreConfig = turbineStore()
    assert.equal(typeof config.create, 'function')
  })

  it('uses the in-process fallback in a forked child that is not a Turbine worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'turbine-plain-fork-'))
    const child = join(dir, 'child.mjs')
    const storeModule = new URL('../src/store.ts', import.meta.url).href
    writeFileSync(
      child,
      `import { turbineStore } from ${JSON.stringify(storeModule)}
       const store = turbineStore({ timeoutMs: 200 }).create(() => undefined)
       await store.put('k', 1)
       process.send({ value: await store.increment('k') }, () => process.exit(0))`,
    )
    try {
      const value = await new Promise<number>((resolve, reject) => {
        // An IPC channel without TURBINE_WORKER, like PM2 or a plain child_process.fork.
        const env = { ...process.env }
        delete env.TURBINE_WORKER
        const forked = fork(child, { serialization: 'json', stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env })
        forked.on('message', (message: { value?: number }) => {
          if (message.value !== undefined) resolve(message.value)
        })
        forked.on('error', reject)
        forked.on('exit', (code) => {
          if (code !== 0) reject(new Error(`child exited with code ${code}`))
        })
      })
      assert.equal(value, 2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a non-JSON value and a stalled primary with FCT_E171', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'turbine-stub-'))
    // A stub primary that connects over IPC but never answers a store request.
    const stub = join(dir, 'stub.mjs')
    const storeModule = new URL('../src/store.ts', import.meta.url).href
    writeFileSync(
      stub,
      `import { turbineStore } from ${JSON.stringify(storeModule)}
       const store = turbineStore({ timeoutMs: 200 }).create(() => undefined)
       const outcomes = []
       try { await store.put('k', undefined) } catch (error) { outcomes.push(error.code) }
       try { await store.get('k') } catch (error) { outcomes.push(error.code) }
       process.send({ outcomes }, () => process.exit(0))`,
    )
    try {
      const outcomes = await new Promise<string[]>((resolve, reject) => {
        // TURBINE_WORKER marks the stub as a Turbine worker, as the supervisor's fork does.
        const child = fork(stub, { serialization: 'json', stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: { ...process.env, TURBINE_WORKER: '1' } })
        // The stub also sends its store requests over this channel; only the final outcome message settles the test.
        child.on('message', (message: { outcomes?: string[] }) => {
          if (message.outcomes !== undefined) resolve(message.outcomes)
        })
        child.on('error', reject)
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(`stub exited with code ${code}`))
        })
      })
      assert.deepEqual(outcomes, ['FCT_E171', 'FCT_E171'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
