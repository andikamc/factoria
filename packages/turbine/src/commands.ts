/**
 * The `fct` commands of Turbine: `turbine:start`, `turbine:reload`, `turbine:stop` and `turbine:status`.
 * Declared structurally (same shape as `@factoria-js/console`'s `Command`) so this package never imports the console.
 */
import { existsSync, readFileSync } from '@factoria-js/support/fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import { startTurbine } from './supervisor.ts'
import type { TurbineHandle, TurbineState, TurbineWorkerInfo } from './supervisor.ts'

/** Older than this, the state file was last written by a Turbine that no longer updates it. */
export const STALE_AFTER_MS = 5000
/** How long `turbine:stop` waits for the primary to exit before it gives up. */
export const STOP_TIMEOUT_MS = 30_000

interface FlagLike {
  readonly type: 'string' | 'boolean' | 'number'
  readonly description: string
  readonly default?: string | boolean | number
}

export interface CommandOutput {
  line(text?: string): void
  table(rows: readonly Readonly<Record<string, unknown>>[], columns?: readonly string[]): void
  success(text: string): void
  warn(text: string): void
  error(text: string): void
  result(data: unknown): void
}

export interface TurbineCommandContext {
  readonly flags: Readonly<Record<string, unknown>>
  readonly output: CommandOutput
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
}

export interface TurbineCommand {
  readonly kind: 'command'
  readonly name: string
  readonly description: string
  readonly definition: {
    readonly description: string
    readonly flags?: Readonly<Record<string, FlagLike>>
    run(context: TurbineCommandContext): Promise<number>
  }
}

/** Where the state file lives for a project: `<rootDir>/storage/framework/turbine.json`. */
export function stateFilePath(rootDir: string): string {
  return join(rootDir, 'storage', 'framework', 'turbine.json')
}

/** Reads the state file, or `undefined` when there is none. A malformed file is treated as absent. */
export function readState(file: string): TurbineState | undefined {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as TurbineState
  } catch {
    return undefined
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else, so it is still alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The running primary named by the state file, or a FCT_E170 error. */
function runningState(file: string): TurbineState {
  const state = readState(file)
  if (state === undefined) {
    throw new FactoriaError('FCT_E170', `No Turbine state file at ${file}. Start Turbine with \`fct turbine:start\`.`)
  }
  if (!isAlive(state.pid)) {
    throw new FactoriaError('FCT_E170', `Turbine (pid ${state.pid}) is not running; the state file is stale.`)
  }
  return state
}

function ageMs(stamp: string, now: number): number {
  return now - Date.parse(stamp)
}

function workerRows(workers: readonly TurbineWorkerInfo[], now: number): Record<string, unknown>[] {
  return workers.map((worker) => ({
    id: worker.id,
    pid: worker.pid ?? '',
    state: worker.state,
    requests: worker.requests,
    rssMb: Math.round(worker.rssMb),
    age: `${Math.round(ageMs(worker.startedAt, now) / 1000)}s`,
  }))
}

/** Resolves the built server entry exactly as `fct start` does (console start.ts): `--entry`, else the config entry, else bin/server. */
function resolveEntry(rootDir: string, out: string, configured: string, configEntry: string | undefined): string {
  const requested = configured !== '' ? configured : (configEntry ?? 'bin/server.ts')
  return isAbsolute(requested) ? requested : resolve(rootDir, out, requested.replace(/\.ts$/, '.js'))
}

/**
 * The project's `factoria.config.ts` `entry` and root directory, read without booting the app. The primary must
 * not run plugins or open connections: the workers do that. Mirrors the console's `loadProject` lookup.
 */
async function readProjectConfig(cwd: string): Promise<{ readonly rootDir: string; readonly entry: string | undefined }> {
  let dir = resolve(cwd)
  while (true) {
    const candidate = join(dir, 'factoria.config.ts')
    if (existsSync(candidate)) {
      const mod = (await import(pathToFileURL(candidate).href)) as { readonly default?: { readonly entry?: string }; readonly entry?: string }
      return { rootDir: dir, entry: (mod.default ?? mod).entry }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new FactoriaError('FCT_E062', 'factoria.config.ts was not found in the current directory or its parents.')
}

function numberFlag(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined
}

function startCommand(): TurbineCommand {
  return {
    kind: 'command',
    name: 'turbine:start',
    description: 'Serve the built app on several worker processes',
    definition: {
      description: 'Run the built server on cluster workers with recycling and rolling reload (build it first with fct build)',
      flags: {
        workers: { type: 'string', description: 'Worker count, or "auto" for the CPUs the cgroup quota allows', default: 'auto' },
        'max-requests': { type: 'number', description: 'Replace a worker after this many requests (jittered)' },
        'max-memory': { type: 'number', description: 'Replace a worker when its resident memory reaches this many MB' },
        'max-age': { type: 'number', description: 'Replace a worker after this age in ms' },
        entry: { type: 'string', description: 'Server entry in the build directory (default: the config entry, then bin/server)', default: '' },
        out: { type: 'string', description: 'Build directory', default: 'dist' },
      },
      async run({ flags, cwd, output, env }) {
        const project = await readProjectConfig(cwd)
        const rootDir = project.rootDir
        const configured = typeof flags.entry === 'string' ? flags.entry : ''
        const entry = resolveEntry(rootDir, String(flags.out ?? 'dist'), configured, project.entry)
        if (!existsSync(entry)) {
          throw new FactoriaError('FCT_E098', `Build output "${relative(rootDir, entry) || entry}" was not found. Run \`fct build\` first.`)
        }
        const workersFlag = typeof flags.workers === 'string' && flags.workers !== '' ? flags.workers : 'auto'
        const workers = workersFlag === 'auto' ? 'auto' : Number(workersFlag)
        const stateFile = stateFilePath(rootDir)
        output.result({ entry, workers, stateFile })
        output.line(`Starting Turbine for ${relative(rootDir, entry) || entry}…`)
        const handle: TurbineHandle = await startTurbine({
          entry,
          workers,
          ...(numberFlag(flags['max-requests']) === undefined ? {} : { maxRequests: numberFlag(flags['max-requests']) }),
          ...(numberFlag(flags['max-memory']) === undefined ? {} : { maxMemoryMb: numberFlag(flags['max-memory']) }),
          ...(numberFlag(flags['max-age']) === undefined ? {} : { maxAgeMs: numberFlag(flags['max-age']) }),
          stateFile,
          env: { ...env, NODE_ENV: env.NODE_ENV ?? 'production' },
        })
        output.success(`Turbine is serving with ${handle.state().workers.length} worker(s), pid ${process.pid}.`)
        try {
          await handle.done
          return 0
        } catch (error) {
          output.error(error instanceof Error ? error.message : String(error))
          return 1
        }
      },
    },
  }
}

function reloadCommand(): TurbineCommand {
  return {
    kind: 'command',
    name: 'turbine:reload',
    description: 'Roll every Turbine worker to fresh processes',
    definition: {
      description: 'Send SIGHUP to the running Turbine primary, which replaces its workers one at a time',
      async run({ output, cwd }) {
        const project = await readProjectConfig(cwd)
        const file = stateFilePath(project.rootDir)
        const state = runningState(file)
        process.kill(state.pid, 'SIGHUP')
        output.success(`Rolling reload requested from Turbine pid ${state.pid}.`)
        return 0
      },
    },
  }
}

function stopCommand(): TurbineCommand {
  return {
    kind: 'command',
    name: 'turbine:stop',
    description: 'Stop the running Turbine',
    definition: {
      description: 'Send SIGTERM to the running Turbine primary and wait until it exits',
      async run({ output, cwd }) {
        const project = await readProjectConfig(cwd)
        const file = stateFilePath(project.rootDir)
        const state = runningState(file)
        process.kill(state.pid, 'SIGTERM')
        const deadline = Date.now() + STOP_TIMEOUT_MS
        while (isAlive(state.pid)) {
          if (Date.now() > deadline) {
            output.error(`Turbine pid ${state.pid} did not exit within ${STOP_TIMEOUT_MS / 1000} s.`)
            return 1
          }
          await new Promise((resolveFn) => setTimeout(resolveFn, 100))
        }
        output.success(`Turbine pid ${state.pid} stopped.`)
        return 0
      },
    },
  }
}

function statusCommand(): TurbineCommand {
  return {
    kind: 'command',
    name: 'turbine:status',
    description: 'Show the running Turbine workers',
    definition: {
      description: 'Print the Turbine state file as a table; a state file older than 5 s is marked stale',
      async run({ output, cwd }) {
        const project = await readProjectConfig(cwd)
        const file = stateFilePath(project.rootDir)
        const state = readState(file)
        if (state === undefined) {
          throw new FactoriaError('FCT_E170', `No Turbine state file at ${file}. Start Turbine with \`fct turbine:start\`.`)
        }
        const now = Date.now()
        const stale = ageMs(state.updatedAt, now) > STALE_AFTER_MS
        output.result(state)
        output.line(`Turbine pid ${state.pid}, entry ${state.entry}, ${state.restarts} restart(s).`)
        if (stale) output.warn(`The state file is stale: last updated ${Math.round(ageMs(state.updatedAt, now) / 1000)} s ago. Turbine may not be running.`)
        output.table(workerRows(state.workers, now), ['id', 'pid', 'state', 'requests', 'rssMb', 'age'])
        return 0
      },
    },
  }
}

/** The four Turbine commands, in the order `fct --help` lists them. */
export function createTurbineCommands(): readonly TurbineCommand[] {
  return [startCommand(), reloadCommand(), stopCommand(), statusCommand()]
}
