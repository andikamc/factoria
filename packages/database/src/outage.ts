/**
 * Outage-aware alerting (1.2.0). An error reporter calls `guard.check(error)` on a connection error; the guard
 * decides whether the database is really down, and whether this is the one alert of the cooldown window.
 *
 * - It opens a FRESH probe connection (never the pool, whose connections may be the problem) up to
 *   `probeAttempts` times. Any answer means "not an outage": the caller logs a warning only.
 * - The cooldown marker is a FILE in `markerDir` (default `os.tmpdir()/factoria-outage-<uid>`, 0700), not the
 *   database or a cache store, which may be down too. Every process and guard sharing the directory shares the
 *   cooldown. The directory must be a real directory owned by this user; files are 0600, are never followed
 *   through a symlink, and are replaced by rename.
 * - One prober at a time: the prober holds `<key>.probe.lock`, created with the exclusive `wx` flag. Others wait
 *   for it (bounded) and read its verdict from `<key>.verdict` instead of probing too.
 * - One alert per cooldown: on "down", each caller tries to claim the alert; the marker's read-compare-write runs
 *   under `<key>.alert.lock` (`wx` again), so exactly one caller per window gets `alert: true`.
 */
import { constants } from '@factoria-js/support/fs'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import type { ConnectionConfig, DatabaseManager, DriverConnection } from './contracts.ts'
import { connectionConfigOf } from './manager.ts'

export interface OutageGuardOptions {
  /** Connection to watch. Default: the manager's default connection. */
  readonly connection?: string
  /** At most one alert per this many ms, across every guard sharing `markerDir`. Default 300 000 (5 min). */
  readonly cooldownMs?: number
  /** Fresh probe connections tried before declaring an outage. Default 3. */
  readonly probeAttempts?: number
  /** Pause between probe attempts in ms. Default 250. */
  readonly probeDelayMs?: number
  /** Time limit of one probe attempt (connect + `select 1`) in ms. Default 3000. */
  readonly probeTimeoutMs?: number
  /**
   * Directory of the cooldown marker and probe lock. Default `os.tmpdir()/factoria-outage-<uid>`, created 0700. A
   * directory that is a symlink, not owned by this user, or writable by others is refused: the guard then probes
   * without a marker (every down verdict alerts) and logs a warning.
   */
  readonly markerDir?: string
  /** Where refusals of an unsafe `markerDir` are reported. Default: `process.emitWarning`. */
  readonly logger?: { warn(message: string): void }
  /** How long a guard that is not the prober waits for the prober's verdict, in ms. Default 10 000. */
  readonly waitMs?: number
  /**
   * Replaces the fresh-connection probe: resolves when the server answers, rejects otherwise. For tests and
   * for engines that need a custom check.
   */
  readonly probe?: (signal: AbortSignal) => Promise<void>
}

/** `outage: false`: the server answered a fresh connection, so the error was transient (log a warning). */
export type OutageVerdict =
  | { readonly outage: false; readonly probed: boolean }
  | {
      readonly outage: true
      /** True for exactly one verdict per cooldown window: send the alert (page, chat, e-mail) now. */
      readonly alert: boolean
      /** True when this call ran the probe; false when it read another prober's verdict. */
      readonly probed: boolean
    }

export interface OutageGuard {
  /** The watched connection. */
  readonly connection: string
  /** Probes (or waits for the running prober) and returns the verdict. `error` is the error being reported. */
  check(error?: unknown): Promise<OutageVerdict>
  /**
   * For readiness after a failed pool query: the same shared probe, without claiming an alert.
   * `'degraded'` when a fresh connection answers (the pool is the problem), `'down'` otherwise.
   */
  status(): Promise<'degraded' | 'down'>
  /** The marker file holding the time of the last alert. */
  readonly markerFile: string
}

/** True for errors that mean "could not get a connection": FCT_E070 and FCT_E122. Use it to call `check()` only for those. */
export function isConnectionError(error: unknown): boolean {
  return isFactoriaError(error) && (error.code === 'FCT_E070' || error.code === 'FCT_E122')
}

/** A lock older than this is left over by a process that died while probing; it is taken over. */
function staleAfter(options: Required<Pick<OutageGuardOptions, 'probeAttempts' | 'probeDelayMs' | 'probeTimeoutMs'>>): number {
  return options.probeAttempts * (options.probeTimeoutMs + options.probeDelayMs) + 5000
}

/** True when `path` exists (a symlink counts as existing, and is never followed). */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** Opening flags that refuse to follow a symlink at the final path component. */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0

/** Reads `path` as text without following a symlink; `undefined` when it is missing, a symlink or unreadable. */
async function readPlain(path: string): Promise<string | undefined> {
  try {
    const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
    try {
      return await handle.readFile('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

/**
 * Replaces `path` atomically: writes a new 0600 file beside it (`wx`, never an existing name), then renames it over
 * `path`. A rename replaces a symlink planted at `path` instead of writing through it.
 */
async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
    try {
      await handle.writeFile(text)
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Creates `file` exclusively (`wx` + O_NOFOLLOW: fails when anything, a symlink included, has that name, atomically
 * across processes), mode 0600. Returns false when another holder has it; a lock older than `staleMs` was left by a
 * process that died holding it and is taken over.
 */
async function lock(file: string, staleMs: number): Promise<boolean> {
  for (let tries = 0; tries < 2; tries++) {
    try {
      const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
      await handle.writeFile(`${process.pid} ${Date.now()}`)
      await handle.close()
      return true
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EEXIST') throw error
      const age = Date.now() - (await lstat(file).then((info) => info.mtimeMs).catch(() => Date.now()))
      if (age < staleMs) return false
      await rm(file, { force: true })
    }
  }
  return false
}

/** The current user id, or undefined where the platform has none (Windows). */
const currentUid = (): number | undefined => (typeof process.getuid === 'function' ? process.getuid() : undefined)

/**
 * Creates `dir` 0700 when missing, then refuses it unless it is a real directory (not a symlink), owned by this
 * user, and not writable by group or others. Returns the reason for a refusal, or undefined when it is safe.
 */
async function safeDirectory(dir: string): Promise<string | undefined> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    return `it could not be created (${error instanceof Error ? error.message : String(error)})`
  }
  const info = await lstat(dir)
  if (info.isSymbolicLink()) return 'it is a symlink'
  if (!info.isDirectory()) return 'it is not a directory'
  const uid = currentUid()
  if (uid !== undefined && info.uid !== uid) return `it is owned by uid ${info.uid}, not ${uid}`
  if (uid !== undefined && (info.mode & 0o022) !== 0) return 'it is writable by group or others'
  return undefined
}

/** One fresh connection: connect without retry, `select 1`, close. Rejects when the server does not answer. */
async function probeFresh(config: ConnectionConfig, signal: AbortSignal): Promise<void> {
  const driver = await config.driver()
  const options = typeof config.options === 'object' && config.options !== null ? { ...config.options, connectRetry: false } : config.options
  const opening = driver.connect(options)
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  aborted.catch(() => undefined)
  let connection: DriverConnection
  try {
    connection = await Promise.race([opening, aborted])
  } catch (error) {
    // A connect that finishes after the timeout is closed, not leaked.
    void opening.then((late) => late.close({ timeout: 1000 })).catch(() => undefined)
    throw error
  }
  try {
    await connection.query('select 1', [], { signal })
  } finally {
    await connection.close({ timeout: 1000 }).catch(() => undefined)
  }
}

/**
 * Creates the guard for one connection of `manager` (from `createDatabaseManager` or the `'db'` binding).
 *
 * ```
 * const verdict = await guard.check(error)
 * if (!verdict.outage) logger.warn(...)          // transient: the server answers
 * else if (verdict.alert) alerting.page(...)     // once per cooldown
 * ```
 */
export function createOutageGuard(manager: DatabaseManager, options: OutageGuardOptions = {}): OutageGuard {
  const target = connectionConfigOf(manager, options.connection)
  if (target === undefined && options.probe === undefined) {
    throw new FactoriaError('FCT_E070', `createOutageGuard: there is no database connection named "${options.connection ?? manager.name}".`)
  }
  const connection = target?.name ?? options.connection ?? manager.name
  const settings = {
    cooldownMs: options.cooldownMs ?? 300_000,
    probeAttempts: Math.max(1, options.probeAttempts ?? 3),
    probeDelayMs: options.probeDelayMs ?? 250,
    probeTimeoutMs: options.probeTimeoutMs ?? 3000,
    waitMs: options.waitMs ?? 10_000,
  }
  // Per user, so another account on the host cannot plant files in it or read its timing.
  const dir = options.markerDir ?? join(tmpdir(), `factoria-outage-${currentUid() ?? 'shared'}`)
  const warn = (message: string): void => {
    if (options.logger !== undefined) options.logger.warn(message)
    else process.emitWarning(message, { code: 'FCT_E122' })
  }
  /** `true` once the directory passed `safeDirectory`; `false` (and warned once) when it was refused. */
  let usable: Promise<boolean> | undefined
  const directoryUsable = (): Promise<boolean> =>
    (usable ??= safeDirectory(dir).then((reason) => {
      if (reason === undefined) return true
      warn(`The outage guard does not use "${dir}" for its marker and lock files: ${reason}. It probes without a cooldown marker, so every outage verdict alerts.`)
      return false
    }))
  // One marker per connection name and engine; the file name never carries host or credentials.
  const key = createHash('sha256').update(`${connection}\0${target?.config.dialect.name ?? 'custom'}`).digest('hex').slice(0, 16)
  const markerFile = join(dir, `${key}.marker`)
  const lockFile = join(dir, `${key}.probe.lock`)
  /** `<time> up|down` of the last probe, for guards that waited instead of probing. */
  const verdictFile = join(dir, `${key}.verdict`)
  /** Held only around the marker's read-compare-write. */
  const alertLockFile = join(dir, `${key}.alert.lock`)
  const probe = options.probe ?? ((signal: AbortSignal) => probeFresh(target!.config, signal))

  /** Up to `probeAttempts` fresh connections; true as soon as one answers. */
  const answers = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < settings.probeAttempts; attempt++) {
      if (attempt > 0) await sleep(settings.probeDelayMs)
      try {
        await probe(AbortSignal.timeout(settings.probeTimeoutMs))
        return true
      } catch {
        // Not answering on this attempt.
      }
    }
    return false
  }

  /** The time of the last alert, or undefined (a missing, symlinked or unreadable marker counts as none). */
  const lastAlert = async (): Promise<number | undefined> => {
    const text = await readPlain(markerFile)
    if (text === undefined) return undefined
    const at = Number(text.trim())
    return Number.isFinite(at) ? at : undefined
  }


  interface Probed {
    readonly up: boolean
    readonly probed: boolean
  }

  const probeAsLeader = async (): Promise<Probed> => {
    try {
      const up = await answers()
      // Followers read this after the lock is gone instead of probing themselves.
      await replaceFile(verdictFile, `${Date.now()} ${up ? 'up' : 'down'}`).catch(() => undefined)
      return { up, probed: true }
    } finally {
      await rm(lockFile, { force: true })
    }
  }

  /** Waits (bounded) for the prober holding the lock, then adopts its verdict. */
  const followLeader = async (since: number): Promise<Probed | undefined> => {
    const deadline = Date.now() + settings.waitMs
    while ((await exists(lockFile)) && Date.now() < deadline) await sleep(25)
    // No verdict yet means the prober is still running past waitMs, or died.
    const [at, state] = ((await readPlain(verdictFile)) ?? '').trim().split(' ')
    if (Number(at) >= since) return { up: state === 'up', probed: false }
    // Still locked after waitMs with no fresh verdict: the lock may be stale or planted, so never trust it. Probe
    // ourselves, without the lock (one extra probe at most per waiting process).
    if (await exists(lockFile)) return { up: await answers(), probed: true }
    // The lock is gone without a verdict for this call (the prober died, or finished just before we looked).
    return undefined
  }

  // Calls inside one process share the running probe instead of contending for the file lock.
  let running: Promise<Probed> | undefined
  const probeShared = (): Promise<Probed> => {
    running ??= (async () => {
      // Only a verdict written after this call started answers it: an older one (an earlier check, or one planted
      // with the lock) says nothing about now.
      const since = Date.now()
      try {
        // An unsafe directory: no shared files at all, every call probes for itself.
        if (!(await directoryUsable())) return { up: await answers(), probed: true }
        // A prober that vanished without a verdict leaves the lock free: take it and probe, a few rounds at most.
        for (let round = 0; round < 3; round++) {
          if (await lock(lockFile, staleAfter(settings))) return await probeAsLeader()
          const verdict = await followLeader(since)
          if (verdict !== undefined) return verdict
        }
        return { up: false, probed: false }
      } finally {
        running = undefined
      }
    })()
    return running
  }

  /**
   * True for exactly one caller per cooldown window, across processes: the read-compare-write of the marker runs
   * under its own exclusive `wx` lock. A caller that finds the lock taken lets that holder alert.
   */
  const claimAlert = async (): Promise<boolean> => {
    // Without a safe directory there is no shared cooldown: alert (failing open is better than a silent outage).
    if (!(await directoryUsable())) return true
    if (!(await lock(alertLockFile, 5000))) return false
    try {
      const last = await lastAlert()
      const now = Date.now()
      if (last !== undefined && now - last < settings.cooldownMs) return false
      await replaceFile(markerFile, String(now))
      return true
    } finally {
      await rm(alertLockFile, { force: true })
    }
  }

  return {
    connection,
    markerFile,
    async check() {
      const { up, probed } = await probeShared()
      if (up) return { outage: false, probed }
      return { outage: true, alert: await claimAlert(), probed }
    },
    async status() {
      return (await probeShared()).up ? 'degraded' : 'down'
    },
  }
}
