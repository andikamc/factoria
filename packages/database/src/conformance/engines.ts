/**
 * Real database engines for the conformance suite, started with the `docker`
 * CLI. This is the Testcontainers pattern without its dependency tree: one throwaway container per
 * engine, a random host port, a readiness probe, and removal on stop (`--rm`).
 *
 * Docker missing: `startEngine` throws EngineUnavailableError; the suite turns that into a skip
 * with the reason, unless `FCT_REQUIRE_DOCKER=1` (CI), where it fails instead. `FCT_DOCKER=0` skips
 * the engines even where docker runs.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Server images the suite can start. `mariadb-server` is a MariaDB server spoken to with the `mysql` engine. */
export type EngineName = 'postgres' | 'mysql' | 'mariadb-server'

export interface RunningEngine {
  readonly engine: EngineName
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password: string
  readonly database: string
  /** `postgres://…` or `mysql://…` for the driver options. */
  readonly url: string
  stop(): Promise<void>
}

/** Docker is not installed or its daemon is not reachable. */
export class EngineUnavailableError extends Error {
  override readonly name = 'EngineUnavailableError'
}

interface EngineSpec {
  readonly image: string
  readonly port: number
  readonly env: (password: string) => string[]
  readonly ready: (id: string, password: string) => string[]
  readonly user: string
  readonly database: string
  readonly scheme: string
}

const SPECS: Readonly<Record<EngineName, EngineSpec>> = {
  postgres: {
    image: process.env.FCT_POSTGRES_IMAGE ?? 'postgres:17-alpine',
    port: 5432,
    env: (password) => ['POSTGRES_PASSWORD=' + password, 'POSTGRES_DB=factoria'],
    // Over TCP, not the socket: the entrypoint runs a socket-only init server, shuts it down and
    // restarts. A socket probe can succeed against that init server, and the test's first TCP
    // connection then lands in the restart ("Connection terminated unexpectedly", tested).
    ready: (id) => ['exec', id, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'factoria', '-c', 'select 1'],
    user: 'postgres',
    database: 'factoria',
    scheme: 'postgres',
  },
  mysql: {
    image: process.env.FCT_MYSQL_IMAGE ?? 'mysql:8.4',
    port: 3306,
    env: (password) => ['MYSQL_ROOT_PASSWORD=' + password, 'MYSQL_DATABASE=factoria'],
    // TCP, not the socket: the entrypoint runs a socket-only server while it initializes.
    ready: (id, password) => ['exec', id, 'mysql', '-h127.0.0.1', '-uroot', `-p${password}`, '-e', 'select 1', 'factoria'],
    user: 'root',
    database: 'factoria',
    scheme: 'mysql',
  },
  // MariaDB 11 images ship the `mariadb` CLI (no `mysql` client) and read MARIADB_* variables.
  'mariadb-server': {
    image: process.env.FCT_MARIADB_IMAGE ?? 'mariadb:11.4',
    port: 3306,
    env: (password) => ['MARIADB_ROOT_PASSWORD=' + password, 'MARIADB_DATABASE=factoria'],
    ready: (id, password) => ['exec', id, 'mariadb', '-h127.0.0.1', '-uroot', `-p${password}`, '-e', 'select 1', 'factoria'],
    user: 'root',
    database: 'factoria',
    scheme: 'mysql',
  },
}

async function docker(args: readonly string[], timeout = 120_000): Promise<string> {
  try {
    const { stdout } = await run('docker', [...args], { timeout })
    return stdout.trim()
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code === 'ENOENT') throw new EngineUnavailableError('docker is not installed')
    throw error
  }
}

/** True when the docker daemon answers. */
export async function dockerAvailable(): Promise<boolean> {
  // `FCT_DOCKER=0` opts out even where docker runs (a CI job that leaves engines to another job).
  if (process.env.FCT_DOCKER === '0' && process.env.FCT_REQUIRE_DOCKER !== '1') return false
  try {
    await docker(['info', '--format', '{{.ServerVersion}}'], 15_000)
    return true
  } catch {
    return false
  }
}

/** Starts a fresh container for `engine` and waits until it accepts queries (default 90 s). */
export async function startEngine(engine: EngineName, options: { readonly timeout?: number } = {}): Promise<RunningEngine> {
  if (!(await dockerAvailable())) throw new EngineUnavailableError('the docker daemon is not reachable')
  const spec = SPECS[engine]
  const password = randomBytes(12).toString('hex')
  const name = `factoria-conformance-${engine}-${randomBytes(4).toString('hex')}`
  const envArgs = spec.env(password).flatMap((entry) => ['-e', entry])
  const id = await docker(['run', '-d', '--rm', '--name', name, ...envArgs, '-p', `127.0.0.1::${spec.port}`, spec.image])
  const stop = async (): Promise<void> => {
    await docker(['rm', '-f', '-v', id], 30_000).catch(() => undefined)
  }
  try {
    const mapping = await docker(['port', id, `${spec.port}/tcp`])
    const port = Number(mapping.split('\n')[0]!.split(':').at(-1))
    if (!Number.isInteger(port)) throw new Error(`docker port returned "${mapping}"`)

    const deadline = Date.now() + (options.timeout ?? 90_000)
    let lastError: unknown
    while (Date.now() < deadline) {
      try {
        await docker(spec.ready(id, password), 15_000)
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }
    if (lastError !== undefined) throw new Error(`${engine} did not become ready in time`, { cause: lastError })

    const host = '127.0.0.1'
    return {
      engine,
      host,
      port,
      user: spec.user,
      password,
      database: spec.database,
      url: `${spec.scheme}://${spec.user}:${password}@${host}:${port}/${spec.database}`,
      stop,
    }
  } catch (error) {
    await stop()
    throw error
  }
}
