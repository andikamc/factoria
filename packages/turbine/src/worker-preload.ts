// Loaded with `--import` into every Turbine worker. It counts the requests the app serves and reports
// them to the primary with the worker's resident memory, so the primary can recycle the worker. It also
// drains the worker when the primary replaces or stops it (see `drain` below).
import { tracingChannel } from 'node:diagnostics_channel'
import http from 'node:http'
import https from 'node:https'
import http2 from 'node:http2'
import net from 'node:net'
import type { Socket } from 'node:net'
import tls from 'node:tls'
import { TRACING_CHANNELS } from '@factoria-js/core'

const REPORT_MS = 1000
let requests = 0

// asyncEnd fires once per request, after the traced handler's promise settles.
tracingChannel(TRACING_CHANNELS.httpRequest).subscribe({
  asyncEnd() {
    requests += 1
  },
})

function report(): void {
  if (typeof process.send !== 'function' || !process.connected) return
  // The channel can close between the check and the write (the primary is disconnecting this worker): the
  // callback takes the EPIPE so it never surfaces as an unhandled 'error' in the app.
  process.send({ turbine: 'stats', requests, rssMb: process.memoryUsage().rss / 1048576 }, (error: Error | null) => {
    void error
  })
}

setInterval(report, REPORT_MS).unref()

// Drain. When the primary replaces or stops this worker it sends `drain` before it disconnects. Disconnecting
// alone closes the app's HTTP servers with `closeIdleConnections()`, which also destroys a connection the
// primary already handed to this worker but whose request has not been read yet: that client gets a reset.
// So the drain stops every listener first (the primary then hands new connections to the other workers) and
// waits until each accepted connection has been answered or has closed, then replies `drained`. A connection
// that never sends a request holds the drain until the primary's `drainTimeoutMs` runs out.
type HttpServer = http.Server | https.Server
type Http2Server = http2.Http2Server | http2.Http2SecureServer

interface Conn {
  served: boolean
  inFlight: number
}

const servers = new Set<net.Server>()
// HTTP connections still open, with whether they have been answered at least once and how many requests are running.
const conns = new Map<Socket, Conn>()
// HTTP/2 sessions still open. Streams are counted per session, so an HTTP/2 stream never enters `conns`.
const h2Sessions = new Map<http2.Http2Session, Conn>()
let draining = false
let drained = false

function isHttp(server: net.Server): server is HttpServer {
  return server instanceof http.Server || server instanceof https.Server
}

// `http2.Http2Server` and `Http2SecureServer` are `net.Server`s but not `http.Server`s: they are told apart by their
// session-level API, which only they have.
function isHttp2(server: net.Server): server is Http2Server {
  return 'updateSettings' in server && typeof server.updateSettings === 'function'
}

// Not answered yet, or answering now. An answered idle keep-alive connection is not busy: the app's own
// shutdown closes it, as before.
function busy(): boolean {
  for (const conn of conns.values()) {
    if (!conn.served || conn.inFlight > 0) return true
  }
  for (const session of h2Sessions.values()) {
    if (!session.served || session.inFlight > 0) return true
  }
  return false
}

function check(): void {
  if (!draining || drained || busy()) return
  drained = true
  if (typeof process.send !== 'function' || !process.connected) return
  process.send({ turbine: 'drained' }, (error: Error | null) => {
    void error
  })
}

// `net.Server.prototype.close` stops accepting without the HTTP pre-close step that destroys idle connections.
// It also removes this worker from the primary's round-robin, which re-routes any connection it refuses.
function stopAccepting(server: net.Server): void {
  if (server.listening) net.Server.prototype.close.call(server)
}

function trackConnection(socket: Socket): void {
  // An HTTP/2 connection over TLS is followed through its session instead, so it is not counted as an HTTP/1 connection.
  if (socket instanceof tls.TLSSocket && socket.alpnProtocol === 'h2') return
  conns.set(socket, { served: false, inFlight: 0 })
  socket.once('close', () => {
    conns.delete(socket)
    check()
  })
}

// Tells an open HTTP/2 session to stop taking new streams while its in-flight ones finish. A session that is
// already closed or destroyed throws here, and then it has nothing left to tell.
function goaway(session: http2.Http2Session): void {
  try {
    session.goaway()
  } catch {
    // Already closed or destroyed: its 'close' removes it from the map.
  }
}

function goawayOpenSessions(): void {
  for (const session of h2Sessions.keys()) goaway(session)
}

function trackHttp2Session(session: http2.Http2Session): void {
  const conn: Conn = { served: false, inFlight: 0 }
  h2Sessions.set(session, conn)
  if (draining) goaway(session)
  session.prependListener('stream', (stream) => {
    conn.inFlight += 1
    stream.once('close', () => {
      conn.inFlight -= 1
      conn.served = true
      check()
    })
  })
  session.once('close', () => {
    h2Sessions.delete(session)
    check()
  })
}

// HTTP/1 requests of a server: an `http.Server`, an `https.Server`, or an HTTP/2 secure server with `allowHTTP1`.
// An HTTP/2 stream is never seen here, because it reaches a session, not the `request` event of an HTTP/1 connection.
function trackHttp1(server: net.Server): void {
  // An HTTPS request arrives on the TLS socket, so that is the one to follow. A TLS handshake still in
  // progress when the drain starts is not followed: if it has not sent a request by the disconnect, the
  // app's shutdown closes it, as before.
  server.prependListener(server instanceof tls.Server ? 'secureConnection' : 'connection', trackConnection)
  server.prependListener('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    const conn = conns.get(req.socket)
    if (conn === undefined) return
    conn.inFlight += 1
    // Answer, then close: a request that arrives while draining must not leave a keep-alive connection behind.
    if (draining) res.setHeader('Connection', 'close')
    res.once('close', () => {
      conn.inFlight -= 1
      conn.served = true
      check()
    })
  })
  // An upgraded connection (WebSocket, CONNECT) leaves HTTP: it is long-lived and the app's shutdown owns it.
  server.prependListener('upgrade', leaveHttp)
  server.prependListener('connect', leaveHttp)
}

function leaveHttp(_req: http.IncomingMessage, socket: Socket): void {
  const conn = conns.get(socket)
  if (conn === undefined) return
  conn.served = true
  check()
}

function track(server: net.Server): void {
  if (servers.has(server)) return
  servers.add(server)
  if (isHttp2(server)) {
    server.prependListener('session', trackHttp2Session)
    // A plain HTTP/2 server has no HTTP/1 requests; a secure one may answer HTTP/1.1 when `allowHTTP1` is set.
    if (server instanceof tls.Server) trackHttp1(server)
  } else if (isHttp(server)) {
    trackHttp1(server)
  }
  server.once('close', () => servers.delete(server))
  if (draining) stopAccepting(server)
}

// Fires once each server is listening, before it can accept a connection.
tracingChannel<{ server?: unknown }>('net.server.listen').subscribe({
  start() {},
  end() {},
  asyncStart() {},
  asyncEnd(context) {
    if (context.server instanceof net.Server) track(context.server)
  },
  error() {},
})

process.on('message', (message: unknown) => {
  if ((message as { turbine?: unknown } | null)?.turbine !== 'drain' || draining) return
  draining = true
  for (const server of servers) stopAccepting(server)
  goawayOpenSessions()
  check()
})
