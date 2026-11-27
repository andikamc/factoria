/**
 * Starts a throwaway Typesense container for the conformance run. Tests skip when Docker is
 * unavailable (or `FCT_DOCKER=0`), unless `FCT_REQUIRE_DOCKER=1`, which turns that into a failure.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export const IMAGE = 'typesense/typesense:27.1'
export const API_KEY = 'factoria-conformance-key'
const PORT = 8108

export interface Engine {
  readonly host: string
  stop(): Promise<void>
}

async function docker(args: readonly string[], timeout = 30_000): Promise<string> {
  const { stdout } = await exec('docker', [...args], { timeout, encoding: 'utf8' })
  return stdout.trim()
}

/** `undefined` when the engine can run, otherwise the reason it cannot. */
export async function unavailable(): Promise<string | undefined> {
  if (process.env['FCT_DOCKER'] === '0') {
    if (process.env['FCT_REQUIRE_DOCKER'] === '1') throw new Error('FCT_REQUIRE_DOCKER=1 conflicts with FCT_DOCKER=0')
    return 'FCT_DOCKER=0'
  }
  try {
    await docker(['info', '--format', '{{.ServerVersion}}'], 15_000)
    return undefined
  } catch (error) {
    if (process.env['FCT_REQUIRE_DOCKER'] === '1') throw new Error('FCT_REQUIRE_DOCKER=1 but docker is unavailable', { cause: error })
    return 'docker is unavailable (docker info failed)'
  }
}

export async function startEngine(): Promise<Engine> {
  const name = `factoria-conformance-typesense-${process.pid}`
  const remove = async (): Promise<void> => {
    await docker(['rm', '-f', '-v', name]).catch(() => undefined)
  }
  try {
    await docker(['run', '-d', '--rm', '--name', name, '-p', `127.0.0.1::${PORT}`, IMAGE, '--data-dir', '/tmp', '--api-key', API_KEY], 600_000)
    const mapped = await docker(['port', name, `${PORT}/tcp`])
    const host = `http://${mapped.split('\n')[0]}`
    const deadline = Date.now() + 90_000
    for (;;) {
      try {
        const response = await fetch(`${host}/health`, { signal: AbortSignal.timeout(2_000) })
        if (response.ok && ((await response.json()) as { ok?: boolean }).ok === true) break
      } catch {
        // not up yet
      }
      if (Date.now() >= deadline) throw new Error('Typesense did not become healthy within 90 s')
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return { host, stop: remove }
  } catch (error) {
    await remove()
    throw error
  }
}
