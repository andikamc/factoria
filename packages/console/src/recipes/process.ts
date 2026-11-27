import { spawn } from 'node:child_process'
import type { SpawnOptions } from 'node:child_process'

/** Runs a command with an argument array (never through a shell) and resolves with its exit code. */
export type ProcessRunner = (command: string, args: readonly string[], cwd: string) => Promise<number>

const spawnRunner: ProcessRunner = (command, args, cwd) =>
  new Promise((resolveExit, reject) => {
    const options: SpawnOptions = { cwd, stdio: 'inherit' }
    const child = spawn(command, [...args], options)
    child.once('error', reject)
    child.once('exit', (code, signal) => resolveExit(code ?? (signal === null ? 0 : 1)))
  })

let runner: ProcessRunner = spawnRunner

/** Runs the package manager for `fct add`. */
export function runProcess(command: string, args: readonly string[], cwd: string): Promise<number> {
  return runner(command, args, cwd)
}

/** @internal Test hook: replace the process runner and get the previous one back. */
export function setProcessRunner(next: ProcessRunner): ProcessRunner {
  const previous = runner
  runner = next
  return previous
}
