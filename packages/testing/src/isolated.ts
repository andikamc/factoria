import { spawn } from 'node:child_process'
import { constants as osConstants } from 'node:os'

/** Options for {@link runIsolated}. */
export interface RunIsolatedOptions {
  /** V8 heap limit (`--max-old-space-size=<mb>`) passed to `process.execPath`. */
  readonly maxOldSpaceSizeMb?: number
  /** Maximum runtime in milliseconds before the child process is killed. Default `30_000`. */
  readonly timeoutMs?: number
  /** Working directory for the spawned process. */
  readonly cwd?: string
  /** Environment variables for the spawned process. Defaults to `process.env` without `node:test` worker variables. */
  readonly env?: Readonly<Record<string, string | undefined>>
}

/** Exit status, captured output, and elapsed time from {@link runIsolated}. */
export interface IsolatedRunResult {
  /** Exit code (or `128 + signal` when terminated by a signal). */
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  /** Elapsed wall-clock duration in milliseconds. */
  readonly ms: number
}

function defaultEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_TEST_WORKER_ID
  return env
}

/**
 * Spawns `script` in an isolated Node process via `process.execPath`, optionally applying
 * `--max-old-space-size` and a timeout, and resolves with `{ code, stdout, stderr, ms }`.
 */
export function runIsolated(
  script: string,
  args: readonly string[] = [],
  options: RunIsolatedOptions = {},
): Promise<IsolatedRunResult> {
  const { maxOldSpaceSizeMb, timeoutMs = 30_000, cwd, env } = options
  if (maxOldSpaceSizeMb !== undefined && (!Number.isInteger(maxOldSpaceSizeMb) || maxOldSpaceSizeMb <= 0)) {
    throw new RangeError('runIsolated: maxOldSpaceSizeMb must be a positive integer')
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('runIsolated: timeoutMs must be a positive finite number')
  }

  const nodeArgs = [
    ...(maxOldSpaceSizeMb === undefined ? [] : [`--max-old-space-size=${maxOldSpaceSizeMb}`]),
    script,
    ...args,
  ]

  return new Promise<IsolatedRunResult>((resolve, reject) => {
    const started = performance.now()
    const child = spawn(process.execPath, nodeArgs, {
      cwd,
      env: env ?? defaultEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let killTimer: NodeJS.Timeout | undefined

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 200)
      killTimer.unref()
    }, timeoutMs)
    timer.unref()

    child.once('error', (error) => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      reject(error)
    })

    child.once('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      const ms = Math.round(performance.now() - started)
      if (timedOut) {
        reject(new Error(`runIsolated: ${script} timed out after ${timeoutMs} ms`))
        return
      }
      const exitCode = code ?? (signal !== null ? 128 + (osConstants.signals[signal] ?? 6) : 1)
      resolve({ code: exitCode, stdout, stderr, ms })
    })
  })
}
