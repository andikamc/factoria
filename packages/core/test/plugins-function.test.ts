import assert from 'node:assert/strict'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import './augment.ts'
import { Env, createApp, defineEnv, definePlugin } from '../src/index.ts'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'factoria-plugins-fn-'))
  dirs.push(dir)
  return dir
}
after(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

const probe = (name: string) => definePlugin({ name, requires: { factoria: '^1.0', plugins: [] }, register() {} })()

describe('plugins as a function of the validated env', () => {
  it('receives the parsed env values, so a number rule arrives as a number', async () => {
    const received: Record<string, unknown>[] = []
    const dir = await tempDir()
    const app = createApp({
      rootDir: dir,
      processEnv: { PORT: '8080', FEATURE_ON: 'yes' },
      env: defineEnv({ PORT: Env.number({ int: true }), FEATURE_ON: Env.boolean({ default: false }) }),
      plugins: (env) => {
        received.push({ ...env })
        return [probe('@acme/from-env')]
      },
    })
    await app.register()
    assert.equal(received.length, 1)
    assert.equal(received[0]?.PORT, 8080)
    assert.equal(received[0]?.FEATURE_ON, true)
    assert.equal(app.plugins.some((plugin) => plugin.name === '@acme/from-env'), true)
  })

  it('leaves the array form unchanged', async () => {
    const dir = await tempDir()
    const app = createApp({ rootDir: dir, processEnv: {}, plugins: [probe('@acme/array')] })
    await app.register()
    assert.equal(app.plugins.some((plugin) => plugin.name === '@acme/array'), true)
  })

  it('gives the function an empty frozen object when no env definition is set', async () => {
    let seen: unknown
    const dir = await tempDir()
    const app = createApp({
      rootDir: dir,
      processEnv: {},
      plugins: (env) => {
        seen = env
        return []
      },
    })
    await app.register()
    assert.deepEqual(seen, {})
    assert.ok(Object.isFrozen(seen))
  })

  it('fails boot when the function throws', async () => {
    const dir = await tempDir()
    const app = createApp({
      rootDir: dir,
      processEnv: {},
      plugins: () => {
        throw new Error('plugin list broke')
      },
    })
    await assert.rejects(app.register(), /plugin list broke/)
  })
})
