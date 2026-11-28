/**
 * WebSocket server (RFC 6455) inside `@factoria-js/http`, with no dependencies.
 *
 * Handshake: `Origin` allow-list (403) and optional `auth` (401) are checked before the 101. Frames:
 * client frames must be masked (1002), control frames ≤ 125 bytes and unfragmented (1002), text must
 * be valid UTF-8 (1007), messages over `maxPayload` close with 1009, too many messages per second with
 * 1008. Heartbeat pings detect dead peers. On shutdown every socket gets close code 1001.
 * permessage-deflate (RFC 7692) is not implemented, so no extension is ever negotiated.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { FactoriaError } from '@factoria-js/core'
import type { StandardSchemaV1 } from '@factoria-js/core'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const CLOSE = Object.freeze({
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  unsupportedData: 1003,
  invalidPayload: 1007,
  policyViolation: 1008,
  messageTooBig: 1009,
  internalError: 1011,
})

export interface WebSocketConnection {
  readonly id: string
  /** The negotiated subprotocol, if any. */
  readonly protocol: string | undefined
  /** Per-connection scratch space (user id, joined channels). */
  readonly data: Map<string, unknown>
  /** Strings go as text frames, bytes as binary, anything else as JSON text. */
  send(message: string | Uint8Array | object): void
  close(code?: number, reason?: string): void
  readonly closed: boolean
}

export interface WebSocketHandlers<M = string | Uint8Array> {
  open?(ws: WebSocketConnection, request: IncomingMessage): void | Promise<void>
  /** With a `schema`, `data` is the validated JSON value; an invalid message closes with 1008. */
  message?(ws: WebSocketConnection, data: M): void | Promise<void>
  close?(ws: WebSocketConnection, code: number, reason: string): void | Promise<void>
}

export interface WebSocketRouteOptions {
  /** Allowed `Origin` values. Required: browsers send it, and a missing check allows cross-site hijacking. Use `['*']` only for non-browser clients. */
  readonly origins: readonly string[]
  /** Runs before the handshake; return false (or throw) to answer 401. */
  readonly auth?: (request: IncomingMessage) => boolean | Promise<boolean>
  /** Subprotocols the server speaks, in preference order. */
  readonly protocols?: readonly string[]
  /** Validates every text message as JSON against this Standard Schema. */
  readonly schema?: StandardSchemaV1
  /** Maximum message size in bytes (after reassembly). Default 1 MiB. */
  readonly maxPayload?: number
  /** Maximum messages per second per connection. Default 100. */
  readonly messagesPerSecond?: number
  /** Ping interval in ms; a peer that misses one pong is closed. Default 30 000. 0 turns it off. */
  readonly heartbeatMs?: number
}

export interface WebSocketRoute {
  readonly path: string
  readonly options: WebSocketRouteOptions
  readonly handlers: WebSocketHandlers<unknown>
}

function reject(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

/** Server that tracks every open connection, so shutdown can close them with 1001. */
export function createWebSocketServer() {
  const open = new Set<Connection>()

  return {
    get size(): number {
      return open.size
    },

    /** Performs the handshake for `route` and starts the connection. */
    async accept(route: WebSocketRoute, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
      const key = req.headers['sec-websocket-key']
      const valid = req.method === 'GET' && req.headers.upgrade?.toLowerCase() === 'websocket' && req.headers['sec-websocket-version'] === '13' && typeof key === 'string' && Buffer.from(key, 'base64').length === 16
      if (!valid) return reject(socket, '400 Bad Request')
      const origin = req.headers.origin
      if (!route.options.origins.includes('*') && (origin === undefined || !route.options.origins.includes(origin))) return reject(socket, '403 Forbidden')
      if (route.options.auth !== undefined) {
        let allowed = false
        try {
          allowed = await route.options.auth(req)
        } catch {
          allowed = false
        }
        if (!allowed) return reject(socket, '401 Unauthorized')
      }
      const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((value) => value.trim()).filter(Boolean)
      const protocol = route.options.protocols?.find((candidate) => offered.includes(candidate))
      const accept = createHash('sha1').update(key + GUID).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protocol === undefined ? '' : `Sec-WebSocket-Protocol: ${protocol}\r\n`}\r\n`)
      const connection = new Connection(socket, route, protocol, () => open.delete(connection))
      open.add(connection)
      await connection.start(req, head)
    },

    /** Sends close 1001 to every connection and waits up to `timeoutMs` for them to finish. */
    async shutdown(timeoutMs = 5000): Promise<void> {
      const all = [...open]
      for (const connection of all) connection.close(CLOSE.goingAway, 'Server shutting down')
      const deadline = Date.now() + timeoutMs
      while (open.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
      for (const connection of open) connection.destroy()
    },
  }
}

export type WebSocketServer = ReturnType<typeof createWebSocketServer>

const decoder = new TextDecoder('utf-8', { fatal: true })

class Connection implements WebSocketConnection {
  readonly id = randomUUID()
  readonly data = new Map<string, unknown>()
  readonly protocol: string | undefined
  readonly #socket: Duplex
  readonly #route: WebSocketRoute
  readonly #onGone: () => void
  #buffer: Buffer = Buffer.alloc(0)
  #fragments: Buffer[] = []
  #fragmentOpcode = 0
  #fragmentBytes = 0
  #closeSent = false
  #closed = false
  #closeCode = 1006
  #closeReason = ''
  #awaitingPong = false
  #heartbeat: NodeJS.Timeout | undefined
  #window = { start: Date.now(), count: 0 }
  /** Messages are handled one after another, in arrival order. */
  #queue: Promise<void> = Promise.resolve()

  constructor(socket: Duplex, route: WebSocketRoute, protocol: string | undefined, onGone: () => void) {
    this.#socket = socket
    this.#route = route
    this.protocol = protocol
    this.#onGone = onGone
  }

  get closed(): boolean {
    return this.#closed
  }

  async start(req: IncomingMessage, head: Buffer): Promise<void> {
    const socket = this.#socket
    socket.on('data', (chunk: Buffer) => this.#receive(chunk))
    socket.on('error', () => socket.destroy())
    socket.on('close', () => this.#finish())
    const interval = this.#route.options.heartbeatMs ?? 30_000
    if (interval > 0) {
      this.#heartbeat = setInterval(() => {
        if (this.#awaitingPong) {
          this.destroy()
          return
        }
        this.#awaitingPong = true
        this.#write(0x9, Buffer.alloc(0))
      }, interval)
      this.#heartbeat.unref()
    }
    try {
      await this.#route.handlers.open?.(this, req)
    } catch {
      this.close(CLOSE.internalError, 'Internal error')
      return
    }
    if (head.length > 0) this.#receive(head)
  }

  send(message: string | Uint8Array | object): void {
    if (this.#closeSent || this.#closed) throw new FactoriaError('FCT_E119', 'The WebSocket is closed.')
    if (typeof message === 'string') this.#write(0x1, Buffer.from(message, 'utf8'))
    else if (message instanceof Uint8Array) this.#write(0x2, Buffer.from(message.buffer, message.byteOffset, message.byteLength))
    else this.#write(0x1, Buffer.from(JSON.stringify(message), 'utf8'))
  }

  close(code: number = CLOSE.normal, reason = ''): void {
    if (this.#closeSent || this.#closed) return
    this.#closeSent = true
    const text = Buffer.from(reason, 'utf8').subarray(0, 123)
    const payload = Buffer.alloc(2 + text.length)
    payload.writeUInt16BE(code, 0)
    text.copy(payload, 2)
    this.#write(0x8, payload)
    this.#closeCode = code
    this.#closeReason = reason
    // The peer answers with its own close; give it a moment, then drop the TCP connection.
    setTimeout(() => this.destroy(), 1000).unref()
  }

  destroy(): void {
    this.#socket.destroy()
  }

  #finish(): void {
    if (this.#closed) return
    this.#closed = true
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat)
    this.#onGone()
    const { close } = this.#route.handlers
    this.#queue = this.#queue.then(async () => {
      try {
        await close?.(this, this.#closeCode, this.#closeReason)
      } catch {
        // A failing close handler must not crash the server.
      }
    })
  }

  #write(opcode: number, payload: Buffer): void {
    if (this.#socket.destroyed) return
    const length = payload.length
    const header = length < 126 ? Buffer.alloc(2) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10)
    header[0] = 0x80 | opcode
    if (length < 126) header[1] = length
    else if (length < 65536) {
      header[1] = 126
      header.writeUInt16BE(length, 2)
    } else {
      header[1] = 127
      header.writeBigUInt64BE(BigInt(length), 2)
    }
    this.#socket.write(Buffer.concat([header, payload]))
  }

  /**
   * "Fail the WebSocket Connection" (RFC 6455 §7.1.7): send the close code, stop reading, and close
   * the TCP connection right away — the server closes TCP first (§7.1.1), it does not wait for the
   * peer's close frame after a protocol error.
   */
  #fail(code: number, reason: string): void {
    this.#buffer = Buffer.alloc(0)
    this.#fragments = []
    this.close(code, reason)
    this.#socket.pause()
    this.#socket.end()
  }

  #receive(chunk: Buffer): void {
    if (this.#closed) return
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    const maxPayload = this.#route.options.maxPayload ?? 1024 * 1024
    for (;;) {
      const buffer = this.#buffer
      if (buffer.length < 2) return
      const fin = (buffer[0]! & 0x80) !== 0
      const rsv = buffer[0]! & 0x70
      const opcode = buffer[0]! & 0x0f
      const masked = (buffer[1]! & 0x80) !== 0
      let length = buffer[1]! & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const big = buffer.readBigUInt64BE(2)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return this.#fail(CLOSE.messageTooBig, 'Frame too large')
        length = Number(big)
        offset = 10
      }
      if (rsv !== 0) return this.#fail(CLOSE.protocolError, 'Reserved bits set')
      if (!masked) return this.#fail(CLOSE.protocolError, 'Client frames must be masked')
      const control = opcode >= 0x8
      if (control && (!fin || length > 125)) return this.#fail(CLOSE.protocolError, 'Invalid control frame')
      if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(opcode)) return this.#fail(CLOSE.protocolError, 'Unknown opcode')
      if (!control && this.#fragmentBytes + length > maxPayload) return this.#fail(CLOSE.messageTooBig, 'Message too big')
      if (buffer.length < offset + 4 + length) return
      const mask = buffer.subarray(offset, offset + 4)
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length))
      for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index & 3]!
      this.#buffer = buffer.subarray(offset + 4 + length)
      if (!this.#frame(fin, opcode, payload)) return
    }
  }

  /** Returns false when the connection stopped reading. */
  #frame(fin: boolean, opcode: number, payload: Buffer): boolean {
    switch (opcode) {
      case 0x8: {
        let code: number = CLOSE.normal
        let reason = ''
        if (payload.length === 1) {
          this.#fail(CLOSE.protocolError, 'Invalid close frame')
          return false
        }
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0)
          const validCode = (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999)
          if (!validCode) {
            this.#fail(CLOSE.protocolError, 'Invalid close code')
            return false
          }
          try {
            reason = decoder.decode(payload.subarray(2))
          } catch {
            this.#fail(CLOSE.invalidPayload, 'Invalid UTF-8 in close reason')
            return false
          }
        }
        if (!this.#closeSent) {
          this.#closeSent = true
          this.#closeCode = code
          this.#closeReason = reason
          this.#write(0x8, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0))
        }
        this.#socket.end()
        return false
      }
      case 0x9:
        if (!this.#closeSent) this.#write(0xa, payload)
        return true
      case 0xa:
        this.#awaitingPong = false
        return true
      case 0x0:
        if (this.#fragmentOpcode === 0) {
          this.#fail(CLOSE.protocolError, 'Continuation without a message')
          return false
        }
        this.#fragments.push(payload)
        this.#fragmentBytes += payload.length
        if (!fin) return true
        return this.#message(this.#fragmentOpcode, Buffer.concat(this.#fragments))
      default:
        if (this.#fragmentOpcode !== 0) {
          this.#fail(CLOSE.protocolError, 'Expected a continuation frame')
          return false
        }
        if (!fin) {
          this.#fragmentOpcode = opcode
          this.#fragments = [payload]
          this.#fragmentBytes = payload.length
          return true
        }
        return this.#message(opcode, payload)
    }
  }

  #message(opcode: number, payload: Buffer): boolean {
    this.#fragmentOpcode = 0
    this.#fragments = []
    this.#fragmentBytes = 0
    if (this.#closeSent) return true
    const now = Date.now()
    if (now - this.#window.start >= 1000) this.#window = { start: now, count: 0 }
    if (++this.#window.count > (this.#route.options.messagesPerSecond ?? 100)) {
      this.#fail(CLOSE.policyViolation, 'Too many messages')
      return false
    }
    let data: unknown
    if (opcode === 0x1) {
      let text: string
      try {
        text = decoder.decode(payload)
      } catch {
        this.#fail(CLOSE.invalidPayload, 'Invalid UTF-8')
        return false
      }
      data = text
      const schema = this.#route.options.schema
      if (schema !== undefined) {
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          this.#fail(CLOSE.policyViolation, 'Message is not JSON')
          return false
        }
        const result = schema['~standard'].validate(parsed)
        if (result instanceof Promise || result.issues !== undefined) {
          this.#fail(CLOSE.policyViolation, 'Message failed validation')
          return false
        }
        data = result.value
      }
    } else {
      if (this.#route.options.schema !== undefined) {
        this.#fail(CLOSE.unsupportedData, 'Binary messages are not accepted')
        return false
      }
      data = new Uint8Array(payload)
    }
    const handler = this.#route.handlers.message
    if (handler !== undefined) {
      this.#queue = this.#queue.then(async () => {
        try {
          await handler(this, data)
        } catch {
          this.close(CLOSE.internalError, 'Internal error')
        }
      })
    }
    return true
  }
}
