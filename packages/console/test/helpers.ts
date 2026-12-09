import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** Temp projects live INSIDE the repo so `@factoria-js/*` resolve through the workspace links. */
export const tmpBase = resolve(import.meta.dirname, '.tmp')
export const repoRoot = resolve(import.meta.dirname, '../../..')
export const fctBin = resolve(import.meta.dirname, '../src/bin/fct.ts')

export function capture() {
  let buf = ''
  return {
    write(chunk: string) {
      buf += chunk
    },
    get output() {
      return buf
    },
  }
}

/** Creates a temp project directory with `files` (relative path → content). */
export function makeProject(prefix: string, files: Readonly<Record<string, string>> = {}): string {
  mkdirSync(tmpBase, { recursive: true })
  const dir = mkdtempSync(resolve(tmpBase, `${prefix}-`))
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(resolve(dir, name)), { recursive: true })
    writeFileSync(resolve(dir, name), content)
  }
  return dir
}

export function removeProjects(dirs: readonly string[]): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  try {
    if (existsSync(tmpBase) && readdirSync(tmpBase).length === 0) rmSync(tmpBase, { recursive: true, force: true })
  } catch {
    // Another test file may be creating or removing its own folder at the same time.
  }
}

/** Polls `condition` every 20 ms; fails after `timeout` ms instead of hanging. */
export async function waitFor(condition: () => boolean | Promise<boolean>, timeout = 15_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeout
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`${what} not met within ${timeout} ms`)
    await sleep(20)
  }
}

export async function freePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (typeof address === 'object' && address !== null ? resolvePort(address.port) : reject(new Error('no port'))))
    })
  })
}

/** Environment for a spawned node that is itself not part of a running `node --test`. */
export function cleanEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_TEST_WORKER_ID
  return env
}

export interface Running {
  readonly child: ChildProcess
  readonly output: () => string
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

/**
 * Spawns `node <args>` (argv array, no shell) and collects its output. Callers kill it in `finally`.
 * `executable` runs another binary instead (a single executable app), without node flags.
 */
export function runNode(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = cleanEnv(), executable?: string): Running {
  const child = spawn(executable ?? process.execPath, executable === undefined ? ['--no-warnings', ...args] : [...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout?.on('data', (chunk: Buffer) => void (out += chunk.toString()))
  child.stderr?.on('data', (chunk: Buffer) => void (out += chunk.toString()))
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  return { child, output: () => out, exited }
}

export async function stop(running: Running): Promise<void> {
  if (running.child.exitCode === null && running.child.signalCode === null) running.child.kill('SIGKILL')
  await running.exited
}

/** Waits until `GET url` answers 200, or the process died (then fails with its output). */
export async function waitForOk(url: string, running: Running, timeout = 20_000): Promise<Response> {
  let last: Response | undefined
  await waitFor(async () => {
    if (running.child.exitCode !== null) throw new Error(`process exited early:\n${running.output()}`)
    try {
      last = await fetch(url)
      return last.status === 200
    } catch {
      return false
    }
  }, timeout, url)
  return last!
}
