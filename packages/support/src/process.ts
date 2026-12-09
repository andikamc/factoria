/**
 * Runs a child process with no shell, an optional timeout, a stop that reaches the whole process tree, capped
 * output and an abort signal. Built on `node:child_process` alone. A non-zero exit is a result, not an error; a
 * spawn failure (ENOENT, EACCES) rejects with the spawn error.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import type { Readable } from 'node:stream'

/** How one stream of the child is handled: kept, dropped, or shared with this process. */
export type ProcessStreamMode = 'capture' | 'ignore' | 'inherit'

/** Options for {@link runProcess}. `shell` is never accepted: passing it rejects with a TypeError. */
export interface RunProcessOptions {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  /** Written to stdin, which is then closed. Without it stdin is ignored. */
  readonly input?: string | Uint8Array
  /** Default `'capture'`. */
  readonly stdout?: ProcessStreamMode
  /** Default `'capture'`. */
  readonly stderr?: ProcessStreamMode
  /** Default `'utf8'`: captured output is decoded to a string. `'buffer'` returns a Buffer. */
  readonly encoding?: 'utf8' | 'buffer'
  /** Most bytes kept per captured stream. Default 1 MiB. Past it the tree is stopped and `truncated` is set. */
  readonly maxOutputBytes?: number
  /** Time limit in milliseconds. No limit by default. On expiry the tree is stopped and `timedOut` is set. */
  readonly timeoutMs?: number
  /** Milliseconds between SIGTERM and SIGKILL. Default 1000. */
  readonly killGraceMs?: number
  /** On abort the tree is stopped and the promise rejects with `signal.reason`. */
  readonly signal?: AbortSignal
  /**
   * Default `true`: on POSIX the child leads its own process group, so stopping signals every process in it.
   * Windows falls back to signalling the child alone.
   */
  readonly killTree?: boolean
  /** Extra pipes after stdin, stdout and stderr, found at `child.stdio[3]` onward. Default 0. */
  readonly extraPipes?: number
  /** Called once the child has spawned, to drive extra pipes. The lifetime, timeout and stop stay with runProcess. */
  readonly onSpawn?: (child: ChildProcess) => void
  /** Never used: a shell is never run. Passing this option rejects with a TypeError. */
  readonly shell?: never
}

/** How a run ended. A timeout or truncation is reported here, not thrown. */
export interface RunProcessResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  /** Empty (`''` or an empty Buffer) when stdout was not captured. */
  readonly stdout: string | Buffer
  /** Empty (`''` or an empty Buffer) when stderr was not captured. */
  readonly stderr: string | Buffer
  readonly timedOut: boolean
  readonly truncated: boolean
  readonly durationMs: number
}

const STDIO_FOR_MODE = { capture: 'pipe', ignore: 'ignore', inherit: 'inherit' } as const
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
const DEFAULT_KILL_GRACE_MS = 1000
/** After exit, how long a captured stream may stay open (a grandchild may hold the pipe) before it is dropped. */
const STREAM_DRAIN_MS = 100
/** The largest delay `setTimeout` accepts. */
const MAX_TIMER_MS = 2_147_483_647

interface Sink {
  readonly stream: Readable
  readonly chunks: Buffer[]
  bytes: number
}

const noop = (): void => undefined

function collect(sink: Sink | undefined, encoding: 'utf8' | 'buffer'): string | Buffer {
  const bytes = sink === undefined ? Buffer.alloc(0) : Buffer.concat(sink.chunks)
  return encoding === 'buffer' ? bytes : bytes.toString('utf8')
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_INVALID_ARG_VALUE' })
}

function validate(options: RunProcessOptions): void {
  if ('shell' in options) {
    throw Object.assign(new TypeError('runProcess never uses a shell; remove the shell option.'), {
      code: 'ERR_INVALID_ARG_VALUE',
    })
  }
  const { maxOutputBytes, timeoutMs, killGraceMs, extraPipes, input, encoding, stdout, stderr } = options
  if (maxOutputBytes !== undefined && !(Number.isSafeInteger(maxOutputBytes) && maxOutputBytes > 0)) {
    throw invalid('maxOutputBytes must be a positive integer.')
  }
  if (timeoutMs !== undefined && !(timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS)) {
    throw invalid('timeoutMs must be above 0 and at most 2147483647.')
  }
  if (killGraceMs !== undefined && !(killGraceMs >= 0 && killGraceMs <= MAX_TIMER_MS)) {
    throw invalid('killGraceMs must be from 0 to 2147483647.')
  }
  if (extraPipes !== undefined && !(Number.isSafeInteger(extraPipes) && extraPipes >= 0)) {
    throw invalid('extraPipes must be a non-negative integer.')
  }
  if (input !== undefined && typeof input !== 'string' && !(input instanceof Uint8Array)) {
    throw invalid('input must be a string or a Uint8Array.')
  }
  if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'buffer') {
    throw invalid('encoding must be "utf8" or "buffer".')
  }
  if (stdout !== undefined && !Object.hasOwn(STDIO_FOR_MODE, stdout)) {
    throw invalid('stdout must be "capture", "ignore" or "inherit".')
  }
  if (stderr !== undefined && !Object.hasOwn(STDIO_FOR_MODE, stderr)) {
    throw invalid('stderr must be "capture", "ignore" or "inherit".')
  }
}

/**
 * Sends `signal` to the child's process group on POSIX when `tree` is set, so every process the child started
 * stops with it. Falls back to the child alone when the group is already gone.
 */
function signalTree(child: ChildProcess, signal: NodeJS.Signals, tree: boolean): void {
  if (tree && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // No group is left; signal the leader below.
    }
  }
  child.kill(signal)
}

/** Whether any process is still in the child's group. EPERM means one exists that this process may not signal. */
function groupAlive(child: ChildProcess, tree: boolean): boolean {
  if (!tree || child.pid === undefined) return false
  try {
    process.kill(-child.pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Runs `file` with `args` and no shell. Resolves with the exit code, signal, captured output and flags. Rejects only
 * when the process cannot be spawned, when `onSpawn` throws, or when `signal` aborts (with `signal.reason`).
 */
export function runProcess(
  file: string,
  args: readonly string[],
  options: RunProcessOptions = {},
): Promise<RunProcessResult> {
  return new Promise((resolve, reject) => {
    validate(options)
    const { signal } = options
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }

    const started = performance.now()
    const encoding = options.encoding ?? 'utf8'
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    const tree = options.killTree !== false && process.platform !== 'win32'
    const extra = Array.from({ length: options.extraPipes ?? 0 }, () => 'pipe' as const)
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: tree,
      windowsHide: true,
      stdio: [
        options.input === undefined ? 'ignore' : 'pipe',
        STDIO_FOR_MODE[options.stdout ?? 'capture'],
        STDIO_FOR_MODE[options.stderr ?? 'capture'],
        ...extra,
      ],
    })

    const sinks: Sink[] = []
    let openStreams = 0
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
    let rejection: { error: unknown } | undefined
    let stopping = false
    let graceFired = false
    let drained = false
    let settled = false
    let timedOut = false
    let truncated = false
    let timeoutTimer: NodeJS.Timeout | undefined
    let graceTimer: NodeJS.Timeout | undefined
    let drainTimer: NodeJS.Timeout | undefined

    const capture = (stream: Readable): Sink => {
      const sink: Sink = { stream, chunks: [], bytes: 0 }
      sinks.push(sink)
      openStreams++
      stream.on('data', (chunk: Buffer) => {
        if (settled) return
        const room = maxOutputBytes - sink.bytes
        if (chunk.length <= room) {
          sink.chunks.push(chunk)
          sink.bytes += chunk.length
          return
        }
        sink.chunks.push(chunk.subarray(0, room))
        sink.bytes = maxOutputBytes
        truncated = true
        stream.destroy()
        stop()
      })
      stream.once('close', () => {
        openStreams--
        maybeFinish()
      })
      stream.on('error', noop)
      return sink
    }
    // `child.stdout` / `child.stderr` are null unless their stdio entry is 'pipe' (captured).
    const stdoutCapture = child.stdout === null ? undefined : capture(child.stdout)
    const stderrCapture = child.stderr === null ? undefined : capture(child.stderr)

    if (child.stdin !== null) {
      child.stdin.on('error', noop)
      if (options.input !== undefined) child.stdin.end(options.input)
    }

    const stop = (): void => {
      if (stopping) return
      stopping = true
      signalTree(child, 'SIGTERM', tree)
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        graceFired = true
        signalTree(child, 'SIGKILL', tree)
        maybeFinish()
      }, killGraceMs)
      // Ref'd on purpose: the run must settle even when the child has already exited. Cleared in `finish`.
    }

    const onAbort = (): void => stop()

    const finish = (): void => {
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(graceTimer)
      clearTimeout(drainTimer)
      signal?.removeEventListener('abort', onAbort)
      child.stdin?.destroy()
      for (const sink of sinks) sink.stream.destroy()
      if (rejection !== undefined) {
        reject(rejection.error)
        return
      }
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      resolve({
        code: exit?.code ?? null,
        signal: exit?.signal ?? null,
        stdout: collect(stdoutCapture, encoding),
        stderr: collect(stderrCapture, encoding),
        timedOut,
        truncated,
        durationMs: performance.now() - started,
      })
    }

    // Settles once the child has exited and its output has ended. A stopped run also waits for the grace period, so
    // a grandchild that ignores SIGTERM is SIGKILLed before the result is returned.
    const maybeFinish = (): void => {
      if (settled || exit === undefined) return
      if (openStreams > 0 && !drained) return
      if (stopping && !graceFired && groupAlive(child, tree)) return
      finish()
    }

    child.on('exit', (code: number | null, exitSignal: NodeJS.Signals | null) => {
      if (settled) return
      exit = { code, signal: exitSignal }
      if (openStreams > 0) {
        drainTimer = setTimeout(() => {
          drained = true
          maybeFinish()
        }, STREAM_DRAIN_MS)
      }
      maybeFinish()
    })
    child.on('error', (error: Error) => {
      // Before a pid exists the spawn itself failed (ENOENT, EACCES). After it, an error is a failed signal; exit still ends the run.
      if (settled || child.pid !== undefined) return
      rejection = { error }
      finish()
    })

    signal?.addEventListener('abort', onAbort, { once: true })
    if (options.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        stop()
      }, options.timeoutMs)
      timeoutTimer.unref()
    }

    if (options.onSpawn !== undefined && child.pid !== undefined) {
      try {
        options.onSpawn(child)
      } catch (error) {
        rejection = { error }
        stop()
      }
    }
  })
}

/**
 * Stops a child and its process group: SIGTERM, then SIGKILL after `killGraceMs` if it is still running. Resolves once
 * the child has exited. Use it for a long-lived child that runProcess does not own. On POSIX the group is signalled
 * only when the child was spawned `detached`; otherwise the child alone is signalled.
 */
export function stopProcessTree(child: ChildProcess, options: { readonly killGraceMs?: number } = {}): Promise<void> {
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  if (!(killGraceMs >= 0 && killGraceMs <= MAX_TIMER_MS)) {
    return Promise.reject(invalid('killGraceMs must be from 0 to 2147483647.'))
  }
  return new Promise((resolve) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const tree = process.platform !== 'win32'
    let exited = false
    let graceFired = false
    let grace: NodeJS.Timeout | undefined

    const settle = (): void => {
      if (!exited || (!graceFired && groupAlive(child, tree))) return
      clearTimeout(grace)
      child.off('exit', onExit)
      resolve()
    }
    const onExit = (): void => {
      exited = true
      settle()
    }

    child.on('exit', onExit)
    signalTree(child, 'SIGTERM', tree)
    grace = setTimeout(() => {
      graceFired = true
      signalTree(child, 'SIGKILL', tree)
      settle()
    }, killGraceMs)
  })
}
