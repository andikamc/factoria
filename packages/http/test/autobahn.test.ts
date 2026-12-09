/**
 * Autobahn TestSuite against the Factoria WebSocket server.
 *
 * Runs the `fuzzingclient` from the `crossbario/autobahn-testsuite` image against an echo server on
 * the host. It needs Docker and runs when `FCT_AUTOBAHN=1` (or `FCT_REQUIRE_DOCKER=1`); otherwise it
 * is skipped with that reason. Excluded, with the reason in `EXCLUDED`:
 * - 12.* and 13.*: permessage-deflate (RFC 7692), which the server does not negotiate.
 */
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { join } from 'node:path'
import { it } from 'node:test'
import { promisify } from 'node:util'
import { createApp } from '@factoria-js/core'
import { createHttpServer, http, websockets, ws } from '../src/index.ts'

const run = promisify(execFile)
const IMAGE = process.env.FCT_AUTOBAHN_IMAGE ?? 'crossbario/autobahn-testsuite:latest'
const EXCLUDED: Readonly<Record<string, string>> = { '12.*': 'permessage-deflate is not implemented', '13.*': 'permessage-deflate is not implemented' }
const wanted = process.env.FCT_AUTOBAHN === '1' || process.env.FCT_REQUIRE_DOCKER === '1'

async function dockerHasImage(): Promise<boolean> {
  try {
    await run('docker', ['image', 'inspect', IMAGE], { timeout: 10_000 })
    return true
  } catch {
    return false
  }
}

it('Autobahn TestSuite: every non-excluded case is OK, NON-STRICT or INFORMATIONAL', { timeout: 15 * 60_000 }, async (context) => {
  if (!wanted) return context.skip('set FCT_AUTOBAHN=1 to run the Autobahn TestSuite (needs Docker)')
  if (!(await dockerHasImage())) {
    if (process.env.FCT_REQUIRE_DOCKER === '1') assert.fail(`Docker image ${IMAGE} is not available`)
    return context.skip(`Docker image ${IMAGE} is not available`)
  }
  const app = createApp({
    name: 'autobahn',
    environment: 'test',
    debug: false,
    processEnv: {},
    plugins: [
      http(),
      websockets({
        routes: [ws('/', { origins: ['*'], maxPayload: 64 * 1024 * 1024, messagesPerSecond: 1_000_000, heartbeatMs: 0 }, { message: (socket, data) => socket.send(data as string | Uint8Array) })],
      }),
    ],
  })
  await app.run()
  // Bound on all interfaces so the container reaches it through host.docker.internal.
  const server = await createHttpServer(app, { host: '0.0.0.0', port: 0, requestTimeout: 600_000 })
  // Under the repository, not tmpdir(): Docker Desktop and colima share only the home directory by default.
  const dir = mkdtempSync(join(import.meta.dirname, '..', '..', '..', '.autobahn-'))
  try {
    const { port } = await server.listen()
    writeFileSync(
      join(dir, 'fuzzingclient.json'),
      JSON.stringify({ outdir: '/data/reports', servers: [{ agent: 'factoria', url: `ws://host.docker.internal:${port}` }], cases: ['*'], 'exclude-cases': Object.keys(EXCLUDED), 'exclude-agent-cases': {} }),
    )
    await run('docker', ['run', '--rm', '--add-host=host.docker.internal:host-gateway', '-v', `${dir}:/data`, IMAGE, 'wstest', '-m', 'fuzzingclient', '-s', '/data/fuzzingclient.json'], { timeout: 14 * 60_000, maxBuffer: 64 * 1024 * 1024 })
    const reportDir = join(dir, 'reports')
    const indexFile = readdirSync(reportDir).find((name) => name === 'index.json')
    assert.ok(indexFile !== undefined, 'the suite wrote reports/index.json')
    const results = JSON.parse(readFileSync(join(reportDir, indexFile), 'utf8')) as Record<string, Record<string, { behavior: string; behaviorClose: string }>>
    const cases = Object.entries(results.factoria ?? {})
    const accepted = new Set(['OK', 'NON-STRICT', 'INFORMATIONAL'])
    const failed = cases.filter(([, result]) => !accepted.has(result.behavior) || !accepted.has(result.behaviorClose))
    const summary = Object.entries(Object.groupBy(cases, ([, result]) => result.behavior)).map(([behavior, list]) => `${behavior}: ${list?.length ?? 0}`)
    context.diagnostic(`Autobahn: ${cases.length} cases (${summary.join(', ')}); excluded ${Object.entries(EXCLUDED).map(([id, why]) => `${id} (${why})`).join(', ')}`)
    assert.ok(cases.length > 200, `expected the full suite, got ${cases.length} cases`)
    assert.deepEqual(failed.map(([id, result]) => `${id}: ${result.behavior}/${result.behaviorClose}`), [])
  } finally {
    await app.shutdown('done')
    await server.close(1000)
    // The container writes its reports as root. On Linux the user running the test cannot delete them
    // (EACCES), so the image removes them first.
    await run('docker', ['run', '--rm', '-v', `${dir}:/data`, '--entrypoint', 'rm', IMAGE, '-rf', '/data/reports'], { timeout: 60_000 }).catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})
