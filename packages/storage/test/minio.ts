/**
 * Starts a throwaway MinIO container for the real S3 tests: random credentials, `--rm`, a random host
 * port on 127.0.0.1, a readiness loop, and `stop()` removes it. Tests skip when Docker is unavailable
 * (or `FCT_DOCKER=0`), unless `FCT_REQUIRE_DOCKER=1`, which turns that into a failure.
 *
 * Image: `minio/minio` on Docker Hub needs a login on some machines, so the first image that can be
 * pulled is used: `FCT_MINIO_IMAGE`, then `minio/minio`, then Chainguard's build of MinIO.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const PORT = 9000
const IMAGES = [process.env.FCT_MINIO_IMAGE, 'minio/minio:latest', 'cgr.dev/chainguard/minio:latest'].filter((image): image is string => image !== undefined && image !== '')

export interface Minio {
  readonly endpoint: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly name: string
  stop(): Promise<void>
}

async function docker(args: readonly string[], timeout = 30_000): Promise<string> {
  const { stdout } = await exec('docker', [...args], { timeout, encoding: 'utf8' })
  return stdout.trim()
}

/** `undefined` when MinIO can run, otherwise the reason it cannot. */
export async function minioUnavailable(): Promise<string | undefined> {
  const required = process.env.FCT_REQUIRE_DOCKER === '1'
  if (process.env.FCT_DOCKER === '0') {
    if (required) throw new Error('FCT_REQUIRE_DOCKER=1 conflicts with FCT_DOCKER=0')
    return 'FCT_DOCKER=0'
  }
  try {
    await docker(['info', '--format', '{{.ServerVersion}}'], 15_000)
    return undefined
  } catch (error) {
    if (required) throw new Error('FCT_REQUIRE_DOCKER=1 but docker is unavailable', { cause: error })
    return 'docker is unavailable (docker info failed)'
  }
}

/** The first image that is present or can be pulled. */
async function pickImage(): Promise<string> {
  const failures: string[] = []
  for (const image of IMAGES) {
    try {
      await docker(['image', 'inspect', image, '--format', '{{.Id}}'])
      return image
    } catch {
      // not present locally
    }
    try {
      await docker(['pull', '-q', image], 600_000)
      return image
    } catch (error) {
      failures.push(`${image}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
    }
  }
  throw new Error(`No MinIO image could be pulled:\n${failures.join('\n')}`)
}

export async function startMinio(): Promise<Minio> {
  const image = await pickImage()
  const name = `factoria-storage-minio-${process.pid}-${randomBytes(3).toString('hex')}`
  const accessKeyId = `fct${randomBytes(6).toString('hex')}`
  const secretAccessKey = randomBytes(24).toString('base64url')
  const remove = async (): Promise<void> => {
    await docker(['rm', '-f', '-v', name]).catch(() => undefined)
  }
  try {
    // tmpfs data dir: MinIO renames inside .minio.sys, which fails across overlay layers on some hosts.
    await docker(
      [
        'run', '-d', '--rm', '--name', name,
        '-p', `127.0.0.1::${PORT}`,
        '--tmpfs', '/data:rw,mode=1777,size=1g',
        '-e', `MINIO_ROOT_USER=${accessKeyId}`,
        '-e', `MINIO_ROOT_PASSWORD=${secretAccessKey}`,
        '--entrypoint', 'minio',
        image, 'server', '/data', '--address', `:${PORT}`,
      ],
      120_000,
    )
    const endpoint = `http://${(await docker(['port', name, `${PORT}/tcp`])).split('\n')[0]}`
    const deadline = Date.now() + 60_000
    for (;;) {
      try {
        const response = await fetch(`${endpoint}/minio/health/ready`, { signal: AbortSignal.timeout(2_000) })
        await response.body?.cancel()
        if (response.ok) break
      } catch {
        // not up yet
      }
      if (Date.now() >= deadline) throw new Error(`MinIO (${image}) did not become ready within 60 s`)
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return { endpoint, accessKeyId, secretAccessKey, name, stop: remove }
  } catch (error) {
    await remove()
    throw error
  }
}
