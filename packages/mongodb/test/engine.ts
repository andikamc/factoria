import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface MongoEngine {
  readonly url: string
  stop(): Promise<void>
}

export type EngineResult = { readonly engine: MongoEngine } | { readonly skip: string }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function docker(args: string[], timeout = 60_000): Promise<string> {
  const { stdout } = await run('docker', args, { timeout })
  return stdout.trim()
}

/** Starts a single-node replica set (transactions need one). Skips with a reason when Docker is unavailable. */
export async function startMongo(): Promise<EngineResult> {
  const required = process.env.FCT_REQUIRE_DOCKER === '1'
  if (process.env.FCT_DOCKER === '0') return { skip: 'FCT_DOCKER=0' }
  try {
    await docker(['info'], 20_000)
  } catch (error) {
    if (required) throw new Error('FCT_REQUIRE_DOCKER=1 but docker is unavailable', { cause: error })
    return { skip: 'docker is unavailable' }
  }
  const name = `factoria-conformance-mongo-${process.pid}`
  let started = false
  try {
    await docker(['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::27017', 'mongo:8', '--replSet', 'rs0', '--bind_ip_all'], 300_000)
    started = true
    const mapping = await docker(['port', name, '27017/tcp'])
    const port = /:(\d+)\s*$/m.exec(mapping.split('\n')[0] ?? '')?.[1]
    if (port === undefined) throw new Error(`cannot parse port mapping: ${mapping}`)
    let ready = false
    for (let attempt = 0; attempt < 60 && !ready; attempt++) {
      try {
        await docker(['exec', name, 'mongosh', '--quiet', '--eval', 'db.runCommand({ ping: 1 }).ok'], 15_000)
        ready = true
      } catch {
        await sleep(1000)
      }
    }
    if (!ready) throw new Error('mongo did not become ready in time')
    await docker(['exec', name, 'mongosh', '--quiet', '--eval', 'try { rs.status().ok } catch (e) { rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "localhost:27017" }] }).ok }'], 30_000)
    let primary = false
    for (let attempt = 0; attempt < 60 && !primary; attempt++) {
      const out = await docker(['exec', name, 'mongosh', '--quiet', '--eval', 'db.hello().isWritablePrimary'], 15_000).catch(() => '')
      if (out.endsWith('true')) primary = true
      else await sleep(500)
    }
    if (!primary) throw new Error('replica set did not elect a primary in time')
    return {
      engine: {
        url: `mongodb://127.0.0.1:${port}/?directConnection=true`,
        stop: async () => {
          await docker(['rm', '-f', '-v', name]).catch(() => undefined)
        },
      },
    }
  } catch (error) {
    if (started) await docker(['rm', '-f', '-v', name]).catch(() => undefined)
    throw error
  }
}
