// A stand-in for a built Factoria app that serves over HTTP/2 with TLS. `/slow` answers after 800 ms, so a test can
// start a drain while the stream is in flight. The certificate comes from the environment: the test generates it.
import http2 from 'node:http2'
import { tracingChannel } from 'node:diagnostics_channel'

const channel = tracingChannel('factoria:http.request')

const server = http2.createSecureServer({
  key: process.env.TLS_KEY,
  cert: process.env.TLS_CERT,
  allowHTTP1: true,
})

server.on('stream', (stream, headers) => {
  const path = headers[':path']
  channel.tracePromise(async () => {
    if (path === '/slow') await new Promise((resolve) => setTimeout(resolve, 800))
    stream.respond({ ':status': 200, 'content-type': 'text/plain' })
    stream.end(`${process.pid}\n`)
  }, { req: { url: path } }).catch(() => undefined)
})

server.listen(Number(process.env.PORT), '127.0.0.1')

// Mirrors the app's graceful shutdown: stop accepting, let in-flight work finish, then exit.
process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
})
