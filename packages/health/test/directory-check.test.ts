import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createApp } from '@factoria-js/core'
import { createHttpServer, http } from '@factoria-js/http'
import { directoryCheck, health } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-health-dir-'))
const dir = join(root, 'views')
const file = join(root, 'views.txt')
const signal = AbortSignal.timeout(5000)

before(() => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, 'not a directory')
})
after(() => rmSync(root, { recursive: true, force: true }))

describe('directoryCheck', () => {
  it('passes for an existing directory', async () => {
    assert.deepEqual(await directoryCheck(dir)(signal), { ok: true })
  })

  it('fails with a message naming a missing path', async () => {
    const missing = join(root, 'nope')
    assert.deepEqual(await directoryCheck(missing)(signal), { ok: false, message: `${missing} does not exist` })
  })

  it('fails with a message naming a file path', async () => {
    assert.deepEqual(await directoryCheck(file)(signal), { ok: false, message: `${file} is not a directory` })
  })

  it('makes /health/ready answer 503 when the directory is missing', async () => {
    const app = createApp({
      name: 'health-dir-test',
      environment: 'test',
      debug: false,
      processEnv: {},
      plugins: [http(), health({ checks: { views: directoryCheck(join(root, 'missing-views')) } })],
    })
    await app.run()
    const server = await createHttpServer(app, { host: '127.0.0.1', port: 0 })
    const address = await server.listen()
    try {
      const ready = await fetch(`http://127.0.0.1:${address.port}/health/ready`)
      assert.equal(ready.status, 503)
      const body = (await ready.json()) as { checks: Record<string, { ok: boolean; message?: string }> }
      assert.equal(body.checks['views']?.ok, false)
      assert.match(body.checks['views']?.message ?? '', /does not exist/)
    } finally {
      await app.shutdown()
      await server.close()
    }
  })
})
