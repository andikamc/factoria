import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isFactoriaError } from '@factoria-js/core'
import { createTurbineCommands, stateFilePath } from '../src/commands.ts'
import type { CommandOutput, TurbineCommand, TurbineCommandContext } from '../src/commands.ts'

const RELOADABLE = fileURLToPath(new URL('./fixtures/reloadable.mjs', import.meta.url))
const roots: string[] = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'turbine-cmd-'))
  roots.push(root)
  mkdirSync(join(root, 'storage', 'framework'), { recursive: true })
  writeFileSync(join(root, 'factoria.config.ts'), 'export default { entry: "bin/server.ts" }\n')
  return root
}

function command(name: string): TurbineCommand {
  const found = createTurbineCommands().find((candidate) => candidate.name === name)
  assert.ok(found, `${name} is registered`)
  return found
}

/** Records every line a command prints, so the tests can check what the user sees. */
function recorder(): { output: CommandOutput; lines: string[]; results: unknown[] } {
  const lines: string[] = []
  const results: unknown[] = []
  const output: CommandOutput = {
    line: (text = '') => lines.push(text),
    table: (rows) => lines.push(...rows.map((row) => JSON.stringify(row))),
    success: (text) => lines.push(text),
    warn: (text) => lines.push(`warn: ${text}`),
    error: (text) => lines.push(`error: ${text}`),
    result: (data) => results.push(data),
  }
  return { output, lines, results }
}

function context(cwd: string, output: CommandOutput, flags: Record<string, unknown> = {}): TurbineCommandContext {
  return { flags, output, cwd, env: {} }
}

function alive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

/** Starts the stand-in primary and resolves once its signal handlers are installed (it prints `ready`). */
function startReloadable(marker: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [RELOADABLE], { env: { ...process.env, MARKER: marker }, stdio: ['ignore', 'pipe', 'ignore'] })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('the reloadable fixture did not start within 10 s'))
    }, 10_000)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!chunk.toString().includes('ready')) return
      clearTimeout(timer)
      resolve(child)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`the reloadable fixture exited early (code ${code}, signal ${signal})`))
    })
  })
}

function writeState(root: string, pid: number, updatedAt = new Date().toISOString()): void {
  writeFileSync(
    stateFilePath(root),
    JSON.stringify({
      pid,
      startedAt: updatedAt,
      entry: '/app/dist/bin/server.js',
      workers: [{ id: 1, pid: 4242, startedAt: updatedAt, requests: 7, rssMb: 60.4, state: 'listening' }],
      restarts: 0,
      updatedAt,
    }),
  )
}

describe('turbine commands', () => {
  it('registers the four turbine commands', () => {
    assert.deepEqual(
      createTurbineCommands().map((candidate) => candidate.name),
      ['turbine:start', 'turbine:reload', 'turbine:stop', 'turbine:status'],
    )
  })

  it('turbine:start rejects a missing build with FCT_E098 before starting any worker', async () => {
    const root = project()
    const { output } = recorder()
    await assert.rejects(
      command('turbine:start').definition.run(context(root, output)),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E098',
    )
    assert.throws(() => readFileSync(stateFilePath(root), 'utf8'), /ENOENT/)
  })

  it('turbine:reload sends SIGHUP to the pid in the state file', async () => {
    const root = project()
    const marker = join(root, 'reloaded.txt')
    const child = await startReloadable(marker)
    try {
      writeState(root, child.pid!)
      const { output, lines } = recorder()
      assert.equal(await command('turbine:reload').definition.run(context(root, output)), 0)
      await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').length > 0)
      assert.equal(readFileSync(marker, 'utf8'), 'reloaded')
      assert.ok(lines.some((line) => line.includes(`${child.pid}`)))
    } finally {
      child.kill('SIGKILL')
    }
  })

  it('turbine:reload reports FCT_E170 when there is no state file', async () => {
    const root = project()
    const { output } = recorder()
    await assert.rejects(
      command('turbine:reload').definition.run(context(root, output)),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E170',
    )
  })

  it('turbine:reload reports FCT_E170 when the recorded pid is dead', async () => {
    const root = project()
    writeState(root, 2 ** 22 + 7)
    const { output } = recorder()
    await assert.rejects(
      command('turbine:reload').definition.run(context(root, output)),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E170',
    )
  })

  it('turbine:stop sends SIGTERM and waits until the primary is gone', async () => {
    const root = project()
    const child = await startReloadable(join(root, 'm'))
    writeState(root, child.pid!)
    const { output, lines } = recorder()
    assert.equal(await command('turbine:stop').definition.run(context(root, output)), 0)
    assert.equal(alive(child), false)
    assert.ok(lines.some((line) => line.includes('stopped')))
  })

  it('turbine:status prints the state as a result and a table', async () => {
    const root = project()
    writeState(root, process.pid)
    const { output, lines, results } = recorder()
    assert.equal(await command('turbine:status').definition.run(context(root, output)), 0)
    assert.equal((results[0] as { pid: number }).pid, process.pid)
    assert.ok(lines.some((line) => line.includes('"requests":7')))
    assert.ok(!lines.some((line) => line.includes('stale')))
  })

  it('turbine:status warns when the state file is older than 5 s', async () => {
    const root = project()
    writeState(root, process.pid, new Date(Date.now() - 60_000).toISOString())
    const { output, lines } = recorder()
    await command('turbine:status').definition.run(context(root, output))
    assert.ok(lines.some((line) => line.includes('stale')))
  })

  it('turbine:status reports FCT_E170 when no state file exists', async () => {
    const root = project()
    const { output } = recorder()
    await assert.rejects(
      command('turbine:status').definition.run(context(root, output)),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E170',
    )
  })
})

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
