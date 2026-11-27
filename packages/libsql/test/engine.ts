import { execFile } from 'node:child_process'
import { connect } from 'node:net'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface ContainerSpec {
  readonly engine: string
  readonly image: string
  readonly port: number
  readonly env: Readonly<Record<string, string>>
  /** Bounded wait for the engine to accept work, in ms. */
  readonly readyTimeout: number
  /** Resolves true once the engine answers a real query; may throw while it is starting. */
  readonly ready: (host: string, port: number) => Promise<boolean>
  readonly platform?: string
}

export interface RunningContainer {
  readonly name: string
  readonly host: string
  readonly port: number
  stop(): Promise<void>
}

/** True when the docker CLI reaches a daemon. `FCT_DOCKER=0` forces false. */
export async function dockerAvailable(): Promise<boolean> {
  if (process.env.FCT_DOCKER === '0') return false
  try {
    await run('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 15_000 })
    return true
  } catch {
    return false
  }
}

function tcpOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const done = (open: boolean): void => {
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(2_000, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function remove(name: string): Promise<void> {
  try {
    await run('docker', ['rm', '-f', '-v', name], { timeout: 60_000 })
  } catch {
    // Already gone.
  }
}

/** Starts a throwaway container, waits until `ready`, and removes it on any failure. */
export async function startContainer(spec: ContainerSpec): Promise<RunningContainer> {
  const name = `factoria-conformance-${spec.engine}-${process.pid}`
  await remove(name)
  const args = ['run', '-d', '--rm', '--name', name, '-p', `127.0.0.1::${spec.port}`]
  if (spec.platform !== undefined) args.push('--platform', spec.platform)
  for (const [key, value] of Object.entries(spec.env)) args.push('-e', `${key}=${value}`)
  args.push(spec.image)
  try {
    await run('docker', args, { timeout: 600_000 })
    const { stdout } = await run('docker', ['port', name, `${spec.port}/tcp`], { timeout: 30_000 })
    const mapped = /:(\d+)\s*$/m.exec(stdout.split('\n')[0] ?? '')
    if (mapped === null) throw new Error(`docker port ${name}: unexpected output ${JSON.stringify(stdout)}`)
    const host = '127.0.0.1'
    const port = Number(mapped[1])
    const deadline = Date.now() + spec.readyTimeout
    let lastError: unknown
    for (;;) {
      if (await tcpOpen(host, port)) {
        try {
          if (await spec.ready(host, port)) break
        } catch (error) {
          lastError = error
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`${spec.engine} was not ready after ${spec.readyTimeout} ms${lastError instanceof Error ? `: ${lastError.message}` : ''}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
    return { name, host, port, stop: () => remove(name) }
  } catch (error) {
    await remove(name)
    throw error
  }
}
