// A stand-in app that runs a tick and counts its runs in the shared store. /count answers the total,
// /owner answers the pid of the worker that ran the most recent tick.
import http from 'node:http'
import { tracingChannel } from 'node:diagnostics_channel'
import { tick, turbineStore } from '../../src/index.ts'

const channel = tracingChannel('factoria:http.request')
const store = turbineStore().create(() => undefined)
const everyMs = Number(process.env.TICK_EVERY_MS)
const scope = process.env.TICK_SCOPE === 'worker' ? 'worker' : 'cluster'

tick('count', async () => {
  await store.increment('runs')
  await store.put('owner', process.pid)
}, { everyMs, scope })

const server = http.createServer((req, res) => {
  channel.tracePromise(async () => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/count') res.end(`${(await store.get('runs')) ?? 0}\n`)
    else res.end(`${(await store.get('owner')) ?? 0}\n`)
  }, { req }).catch(() => undefined)
})

server.listen(Number(process.env.PORT), '127.0.0.1')
process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
  server.closeIdleConnections()
})
