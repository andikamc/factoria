import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { startTurbine } from '../src/index.ts'
import type { TurbineHandle, TurbineOptions } from '../src/index.ts'

const TICK_SERVER = fileURLToPath(new URL('./fixtures/tick-server.mjs', import.meta.url))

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

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function startTickApp(env: Record<string, string>): Promise<{ handle: TurbineHandle; port: number; dir: string }> {
  const port = await freePort()
  const dir = mkdtempSync(join(tmpdir(), 'turbine-tick-'))
  const options: TurbineOptions = {
    entry: TICK_SERVER,
    workers: 3,
    env: { PORT: String(port), ...env },
    stateFile: join(dir, 'turbine.json'),
    signals: false,
    drainTimeoutMs: 2000,
  }
  const handle = await startTurbine(options)
  return { handle, port, dir }
}

describe('tick across cluster workers', { concurrency: false }, () => {
  it('runs a cluster tick once per interval, not once per worker', async () => {
    const { handle, port, dir } = await startTickApp({ TICK_EVERY_MS: '200', TICK_SCOPE: 'cluster' })
    try {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      const count = Number(await get(port, '/count'))
      // Three workers would give about 22; one runner gives about 7.
      assert.ok(count >= 4 && count <= 10, `expected 4..10 runs, got ${count}`)
    } finally {
      await handle.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('moves a cluster tick to another worker when its owner is killed', async () => {
    const { handle, port, dir } = await startTickApp({ TICK_EVERY_MS: '200', TICK_SCOPE: 'cluster' })
    try {
      await until(() => handle.state().workers.filter((worker) => worker.state === 'listening').length === 3)
      await new Promise((resolve) => setTimeout(resolve, 600))
      const before = Number(await get(port, '/count'))
      const owner = Number(await get(port, '/owner'))
      process.kill(owner, 'SIGKILL')
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const after = Number(await get(port, '/count'))
      assert.ok(after > before + 2, `the tick should keep running after its owner died: ${before} -> ${after}`)
    } finally {
      await handle.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs a worker-scope tick in every worker', async () => {
    const { handle, port, dir } = await startTickApp({ TICK_EVERY_MS: '200', TICK_SCOPE: 'worker' })
    try {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      // Each worker increments the shared counter, so three workers give roughly three times the cluster count.
      const count = Number(await get(port, '/count'))
      assert.ok(count >= 15, `expected at least 15 worker-scope runs, got ${count}`)
    } finally {
      await handle.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

