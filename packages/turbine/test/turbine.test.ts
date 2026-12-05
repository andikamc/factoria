import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import {
  concurrently,
  createCrashLoop,
  createTurbineCommands,
  isStale,
  readState,
  resolveWorkers,
  scaledLimit,
  validateOptions,
  writeState,
} from '../src/index.ts'
import type { TurbineState } from '../src/index.ts'

function state(overrides: Partial<TurbineState> = {}): TurbineState {
  return { pid: process.pid, entry: 'bin/server.ts', workers: [], restarts: 0, updatedAt: new Date().toISOString(), ...overrides }
}

test('workers resolve from a number and refuse an invalid one', () => {
  assert.equal(resolveWorkers(3), 3)
  assert.ok(resolveWorkers('auto') >= 1)
  assert.equal(resolveWorkers(undefined), resolveWorkers('auto'))
  assert.throws(() => resolveWorkers(0), (error: unknown) => (error as FactoriaError).code === 'FCT_E150')
  assert.throws(() => resolveWorkers(1.5), (error: unknown) => (error as FactoriaError).code === 'FCT_E150')
})

test('validateOptions names the invalid option', () => {
  assert.doesNotThrow(() => validateOptions({ workers: 2, maxRequests: 100 }))
  for (const options of [{ maxRequests: 0 }, { maxMemoryMb: -1 }, { maxAgeMs: 0 }, { drainTimeoutMs: -5 }]) {
    assert.throws(() => validateOptions(options), (error: unknown) => (error as FactoriaError).code === 'FCT_E150' && (error as FactoriaError).meta.option !== undefined)
  }
  assert.throws(() => validateOptions({ jitter: 2 }), (error: unknown) => (error as FactoriaError).code === 'FCT_E150')
  assert.throws(() => validateOptions({ crashLoop: { max: 0, windowMs: 1 } }), (error: unknown) => (error as FactoriaError).code === 'FCT_E150')
})

test('the crash-loop counter trips once the window holds more exits than the limit', () => {
  let clock = 0
  const crashes = createCrashLoop({ max: 3, windowMs: 1_000 }, () => clock)
  assert.equal(crashes.record(), false)
  assert.equal(crashes.record(), false)
  assert.equal(crashes.record(), false)
  assert.equal(crashes.record(), true, 'the fourth exit in the window trips it')
  clock = 5_000
  assert.equal(crashes.tripped, true, 'it stays tripped')
})

test('a crash older than the window no longer counts', () => {
  let clock = 0
  // A max of 2 means the third exit inside the window trips it.
  const crashes = createCrashLoop({ max: 2, windowMs: 100 }, () => clock)
  crashes.record()
  crashes.record()
  clock = 500
  // Both earlier exits are now outside the window, so this is the first exit of a fresh window.
  assert.equal(crashes.record(), false)
  assert.equal(crashes.count, 1)
  clock = 550
  assert.equal(crashes.record(), false)
  clock = 600
  assert.equal(crashes.record(), true, 'the third exit inside the new window trips it')
})

test('a jittered limit stays positive and near the configured value', () => {
  assert.equal(scaledLimit(undefined, 0.1), undefined)
  assert.equal(scaledLimit(100, 0, () => 0.5), 100)
  const low = scaledLimit(100, 0.1, () => 0)
  const high = scaledLimit(100, 0.1, () => 1)
  assert.ok(low! >= 90 && low! <= 100)
  assert.ok(high! >= 100 && high! <= 110)
  assert.equal(scaledLimit(1, 0.5, () => 0), 1, 'never zero')
})

test('the state file is written atomically, read back, and removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-turbine-'))
  const previous = process.cwd()
  try {
    process.chdir(dir)
    await writeState(state({ workers: [{ id: 1, pid: 2, state: 'listening', requests: 0, memoryMb: 0 }] }), 'storage/framework/turbine.json')
    const raw = readFileSync(join(dir, 'storage/framework/turbine.json'), 'utf8')
    assert.ok(raw.endsWith('\n'))
    assert.equal(JSON.parse(raw).workers.length, 1)
    assert.deepEqual(readdirSync(join(dir, 'storage/framework')).filter((name) => name.endsWith('.tmp')), [], 'no temporary file is left behind')
    const read = await readState('storage/framework/turbine.json')
    assert.equal(read?.pid, process.pid)
  } finally {
    process.chdir(previous)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readState is undefined for a missing file and for a dead primary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-turbine-'))
  const previous = process.cwd()
  try {
    process.chdir(dir)
    assert.equal(await readState('absent.json'), undefined)
    // Pid 2^22 is above the default maximum on every Unix, so the kill probe fails and the state is treated as dead.
    await writeState(state({ pid: 4_194_303 }), 'dead.json')
    assert.equal(await readState('dead.json'), undefined)
  } finally {
    process.chdir(previous)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a state older than five seconds is stale', () => {
  const now = Date.parse('2026-12-05T12:00:00.000Z')
  assert.equal(isStale(state({ updatedAt: '2026-12-05T11:59:50.000Z' }), now), true)
  assert.equal(isStale(state({ updatedAt: '2026-12-05T11:59:58.000Z' }), now), false)
})

test('the plugin contributes four turbine commands and binds nothing', () => {
  const names = createTurbineCommands().map((command) => (command as { name: string }).name)
  assert.deepEqual(names, ['turbine:start', 'turbine:reload', 'turbine:status', 'turbine:stop'])
})

test('turbine:reload and turbine:status refuse when no instance runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-turbine-'))
  const previous = process.cwd()
  try {
    process.chdir(dir)
    const commands = createTurbineCommands({ stateFile: 'absent.json' }) as unknown as { name: string; run(): Promise<unknown> }[]
    for (const name of ['turbine:reload', 'turbine:status', 'turbine:stop']) {
      const command = commands.find((entry) => entry.name === name)!
      await assert.rejects(command.run(), (error: unknown) => (error as FactoriaError).code === 'FCT_E152')
    }
  } finally {
    process.chdir(previous)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrently runs a real module and returns results in input order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-turbine-pool-'))
  const modulePath = join(dir, 'tasks.mjs')
  writeFileSync(modulePath, 'export async function double(n) { return n * 2 }\nexport function boom() { throw new Error("deliberate") }\n')
  try {
    const moduleUrl = new URL(`file://${modulePath}`).href
    const results = await concurrently<number>(
      [1, 2, 3, 4].map((value) => ({ module: moduleUrl, export: 'double', args: [value] })),
      { maxThreads: 2 },
    )
    assert.deepEqual(results, [2, 4, 6, 8])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a throwing task rejects with FCT_E154 and names its index', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-turbine-pool-'))
  const modulePath = join(dir, 'tasks.mjs')
  writeFileSync(modulePath, 'export async function double(n) { return n * 2 }\nexport function boom() { throw new Error("deliberate") }\n')
  try {
    const moduleUrl = new URL(`file://${modulePath}`).href
    const failure = await concurrently(
      [
        { module: moduleUrl, export: 'double', args: [1] },
        { module: moduleUrl, export: 'boom', args: [] },
        { module: moduleUrl, export: 'double', args: [3] },
      ],
      { maxThreads: 1 },
    ).catch((error: unknown) => error)
    assert.ok(failure instanceof FactoriaError)
    assert.equal(failure.code, 'FCT_E154')
    assert.equal(failure.meta.index, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing export is FCT_E154 rather than an unhandled rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fct-turbine-pool-'))
  const modulePath = join(dir, 'tasks.mjs')
  writeFileSync(modulePath, 'export const present = 1\n')
  try {
    const failure = await concurrently([{ module: new URL(`file://${modulePath}`).href, export: 'absent', args: [] }]).catch((error: unknown) => error)
    assert.ok(failure instanceof FactoriaError)
    assert.equal(failure.code, 'FCT_E154')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('more than 1024 tasks and a bad maxThreads are refused', async () => {
  const tooMany = Array.from({ length: 1_025 }, () => ({ module: 'file:///nonexistent.mjs', export: 'x' }))
  await assert.rejects(concurrently(tooMany), (error: unknown) => (error as FactoriaError).code === 'FCT_E150')
  await assert.rejects(concurrently([], { maxThreads: 0 }), (error: unknown) => (error as FactoriaError).code === 'FCT_E150')
  assert.deepEqual(await concurrently([]), [])
})
