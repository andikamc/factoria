import { timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from '@factoria-js/support/fs/promises'
import { dirname, join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { readCookie } from '@factoria-js/support'
import type { MaintenanceOptions } from './contracts.ts'
import { DEFAULT_HEALTH_PATHS } from './health-paths.ts'

/** The state file `fct down` writes and the running app reads. Every field is optional. */
export interface MaintenanceState {
  /** Seconds a client should wait before retrying, sent as `Retry-After`. */
  readonly retry?: number
  /** Message for the 503 body. */
  readonly message?: string
  /** Bypass secret: visiting `/<secret>` sets the bypass cookie. Kept in a file readable by the owner only. */
  readonly secret?: string
  /** Addresses that go through while down, in addition to `MaintenanceOptions.allowIps`. */
  readonly allowIps?: readonly string[]
}

/** Cookie that carries the bypass after `/<secret>` is visited. Its value is the kernel's random token, never the secret. */
export const MAINTENANCE_COOKIE = 'fct_maintenance'

/** How long the gate reuses its answer before it checks the state file again. */
const CHECK_INTERVAL_MS = 1000

/** Default state file under the app root: `storage/framework/maintenance.json`. */
export function defaultMaintenanceFile(rootDir: string): string {
  return join(rootDir, 'storage', 'framework', 'maintenance.json')
}

/**
 * Writes the state file, creating its folder. The file is written to a temporary name and renamed, so a reader
 * never sees half of it. It is created owner-only (`0600`) because it holds the bypass secret.
 */
export async function writeMaintenanceState(file: string, state: MaintenanceState): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(temp, file)
}

/** Removes the state file. A missing file already means "up". */
export async function clearMaintenanceState(file: string): Promise<void> {
  await rm(file, { force: true })
}

/**
 * Reads the state file. `undefined` when the file is missing (the app is up). A file that exists but is not a
 * JSON object counts as down with no settings, so a damaged file never opens the app.
 */
export async function readMaintenanceState(file: string): Promise<MaintenanceState | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const parsed = JSON.parse(text) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as MaintenanceState) : {}
  } catch {
    return {}
  }
}

/** Constant-time string comparison. Strings of different lengths are unequal without comparing their content. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** Answers whether the app is down right now, reading the state file at most once per second. */
export interface MaintenanceGate {
  /** The state while down, `undefined` while up. `now` is injectable for tests. */
  current(now?: number): Promise<MaintenanceState | undefined>
}

/**
 * The per-request check. Between reads it returns the cached answer, so a request costs no file access. A missing
 * file means up. Any other failure to read the file keeps the app down: a broken file must not open it.
 */
export function createMaintenanceGate(file: string): MaintenanceGate {
  let checkedAt = Number.NEGATIVE_INFINITY
  let cached: MaintenanceState | undefined
  let cachedMtime: number | undefined
  return {
    async current(now = Date.now()) {
      if (now - checkedAt < CHECK_INTERVAL_MS) return cached
      checkedAt = now
      let mtime: number
      try {
        mtime = (await stat(file)).mtimeMs
      } catch (error) {
        cached = (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : {}
        cachedMtime = undefined
        return cached
      }
      if (mtime !== cachedMtime) {
        cached = await readMaintenanceState(file)
        cachedMtime = mtime
      }
      return cached
    },
  }
}

/**
 * Whether a request goes through while down: a route marked `meta: { maintenance: 'allow' }`, a health path, an
 * allowed client address, or a valid bypass cookie. Compared with `ctx.clientIp`.
 */
export function isMaintenanceExempt(
  ctx: HttpContext,
  state: MaintenanceState,
  options: MaintenanceOptions | undefined,
  routeAllowed: boolean,
  bypassToken: string,
): boolean {
  if (routeAllowed) return true
  if ((options?.healthPaths ?? DEFAULT_HEALTH_PATHS).includes(ctx.url.pathname)) return true
  const ip = ctx.clientIp
  if (ip !== undefined && [...(options?.allowIps ?? []), ...(state.allowIps ?? [])].includes(ip)) return true
  const cookie = readCookie(ctx.headers.get('cookie'), MAINTENANCE_COOKIE)
  return cookie !== undefined && safeEqual(cookie, bypassToken)
}

/**
 * The error answered while down: 503 FCT_E146. When the state sets `retry`, the answer carries `Retry-After`
 * (through `meta.headers`) and the value stays in `meta.retryAfter` for the logs.
 */
export function maintenanceError(state: MaintenanceState): FactoriaError {
  const meta = state.retry === undefined ? {} : { retryAfter: state.retry, headers: { 'retry-after': String(state.retry) } }
  return new FactoriaError('FCT_E146', state.message ?? 'The application is down for maintenance.', { status: 503, expose: true, meta })
}
