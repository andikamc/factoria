// A stand-in for a built Factoria app: answers with its pid and publishes each request on the
// Factoria HTTP tracing channel, so the Turbine preload counts it exactly as it counts real requests.
import http from 'node:http'
import { tracingChannel } from 'node:diagnostics_channel'

const channel = tracingChannel('factoria:http.request')

const server = http.createServer((req, res) => {
  channel.tracePromise(async () => {
    res.end(`${process.pid}\n`)
  }, { req }).catch(() => undefined)
})

server.listen(Number(process.env.PORT), '127.0.0.1')

// Mirrors the app's graceful shutdown: stop accepting, let in-flight requests finish, then exit.
process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
  server.closeIdleConnections()
})
