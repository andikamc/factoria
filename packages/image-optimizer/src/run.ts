import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'

/** Bounds of one run of an optimizer binary. */
export interface RunLimits {
  /** Milliseconds before the tool is stopped. */
  readonly timeoutMs: number
  /** Most stderr characters kept; a tool printing more is stopped. */
  readonly maxBuffer: number
  /** Exit codes that count as success. */
  readonly okCodes: readonly number[]
  /** Stops the run. The promise then rejects with `signal.reason`. */
  readonly signal?: AbortSignal
}

/** How one run ended. A failing tool is an `ok: false` value, not a thrown error. */
export type RunOutcome = { readonly ok: true } | { readonly ok: false; readonly message: string }

/** Time between SIGTERM and SIGKILL for a tool that ignores SIGTERM. */
const KILL_GRACE_MS = 1000

/**
 * Sends `signal` to the child's process group on POSIX, so the children of a shell-script tool stop with it.
 * The group is set up by `detached` below; without it the child is signalled alone.
 */
function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // The group is already gone; signal the child itself below.
    }
  }
  child.kill(signal)
}

function describeExit(code: number | null, exitSignal: NodeJS.Signals | null, stderr: string): string {
  const cause = exitSignal === null ? `exited with code ${code}` : `was killed by ${exitSignal}`
  const tail = stderr.trim().slice(-300)
  return tail === '' ? cause : `${cause}: ${tail}`
}

/**
 * Runs `file` with `args` and no shell (`spawn` with `shell: false`). Resolves with the outcome, and a tool that
 * fails, times out or prints too much is an `ok: false` value. Rejects only when the signal aborts.
 */
export function runBinary(file: string, args: readonly string[], limits: RunLimits): Promise<RunOutcome> {
  return new Promise((resolve, reject) => {
    const { signal } = limits
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const child = spawn(file, [...args], {
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    let failure: string | undefined
    let killTimer: NodeJS.Timeout | undefined
    let finished = false

    const stop = (reason: string): void => {
      failure ??= reason
      if (killTimer !== undefined) return
      signalTree(child, 'SIGTERM')
      killTimer = setTimeout(() => signalTree(child, 'SIGKILL'), KILL_GRACE_MS)
    }
    const onAbort = (): void => stop('aborted')
    const timer = setTimeout(() => stop(`timed out after ${limits.timeoutMs} ms`), limits.timeoutMs)

    // Settles once. Resolving on `exit` (not `close`) keeps a grandchild that holds the pipe from hanging the run.
    const finish = (settle: () => void): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
      child.stderr.destroy()
      settle()
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      if (stderr.length > limits.maxBuffer) {
        stderr = stderr.slice(0, limits.maxBuffer)
        stop(`printed more than ${limits.maxBuffer} characters`)
      }
    })
    child.once('error', (error) => finish(() => resolve({ ok: false, message: error.message })))
    child.once('exit', (code, exitSignal) =>
      finish(() => {
        if (signal?.aborted) reject(signal.reason)
        else if (failure !== undefined) resolve({ ok: false, message: failure })
        else if (code !== null && limits.okCodes.includes(code)) resolve({ ok: true })
        else resolve({ ok: false, message: describeExit(code, exitSignal, stderr) })
      }),
    )
  })
}
