// A stand-in app that uses the shared store: every /inc request increments a counter and answers its value.
import http from 'node:http'
import { tracingChannel } from 'node:diagnostics_channel'
import { turbineStore } from '../../src/store.ts'

const channel = tracingChannel('factoria:http.request')
const store = turbineStore().create(() => undefined)

const server = http.createServer((req, res) => {
  channel.tracePromise(async () => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/inc') {
      const value = await store.increment('hits')
      res.end(`${value}\n`)
    } else {
      res.end('ok\n')
    }
  }, { req }).catch(() => undefined)
})

server.listen(Number(process.env.PORT), '127.0.0.1')
process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
  server.closeIdleConnections()
})
