import { connect } from 'node:net'
import type { Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { FactoriaError } from '@factoria-js/core'

/** A decoded RESP2 reply. */
export type RespValue = string | number | null | RespError | readonly RespValue[]

/** An `-ERR …` reply from the server. */
export class RespError extends Error {
  override readonly name = 'RespError'
}

function respFailed(message: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E097', message, cause === undefined ? {} : { cause })
}

/** Encodes a command as a RESP2 array of bulk strings. */
export function encodeCommand(args: readonly (string | number)[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)]
  for (const arg of args) {
    const bytes = Buffer.from(String(arg), 'utf8')
    parts.push(Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n'))
  }
  return Buffer.concat(parts)
}

/** Incremental RESP2 decoder: `push` buffers bytes, `next` returns one complete reply or `undefined`. */
export class RespDecoder {
  #buffer: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): void {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
  }

  next(): { value: RespValue } | undefined {
    const parsed = this.#parse(0)
    if (parsed === undefined) return undefined
    this.#buffer = this.#buffer.subarray(parsed.end)
    return { value: parsed.value }
  }

  #line(offset: number): { text: string; end: number } | undefined {
    const index = this.#buffer.indexOf('\r\n', offset)
    if (index === -1) return undefined
    return { text: this.#buffer.toString('utf8', offset + 1, index), end: index + 2 }
  }

  #parse(offset: number): { value: RespValue; end: number } | undefined {
    if (offset >= this.#buffer.length) return undefined
    const type = String.fromCharCode(this.#buffer[offset] ?? 0)
    const line = this.#line(offset)
    if (line === undefined) return undefined
    switch (type) {
      case '+':
        return { value: line.text, end: line.end }
      case '-':
        return { value: new RespError(line.text), end: line.end }
      case ':':
        return { value: Number(line.text), end: line.end }
      case '$': {
        const length = Number(line.text)
        if (length === -1) return { value: null, end: line.end }
        if (this.#buffer.length < line.end + length + 2) return undefined
        return { value: this.#buffer.toString('utf8', line.end, line.end + length), end: line.end + length + 2 }
      }
      case '*': {
        const count = Number(line.text)
        if (count === -1) return { value: null, end: line.end }
        const items: RespValue[] = []
        let cursor = line.end
        for (let index = 0; index < count; index++) {
          const item = this.#parse(cursor)
          if (item === undefined) return undefined
          items.push(item.value)
          cursor = item.end
        }
        return { value: items, end: cursor }
      }
      default:
        throw respFailed(`Unexpected RESP type byte ${JSON.stringify(type)}.`)
    }
  }
}

export interface RespClientOptions {
  /** `redis://`, `rediss://`, `valkey://` or `valkeys://`, with optional `user:password@` and `/db`. */
  readonly url: string
  /** Default 5000. */
  readonly connectTimeoutMs?: number
  /**
   * Receives pub/sub pushes (`message` / `pmessage` arrays) instead of the command queue. Set it only
   * on a connection dedicated to SUBSCRIBE.
   */
  readonly onPush?: (push: readonly RespValue[]) => void
}

export interface RespClient {
  /** Sends one command; a server error reply rejects with FCT_E097. */
  command(args: readonly (string | number)[]): Promise<RespValue>
  close(): Promise<void>
}

const SCHEMES = new Set(['redis:', 'rediss:', 'valkey:', 'valkeys:'])

/**
 * A minimal pipelined RESP2 client with no SDK dependency. Replies are matched to commands in FIFO
 * order, which RESP guarantees on one connection. The connection opens on the first command and
 * reopens after it drops.
 */
export function createRespClient(options: RespClientOptions): RespClient {
  const url = new URL(options.url)
  if (!SCHEMES.has(url.protocol)) throw respFailed(`Unsupported cache URL scheme ${url.protocol}; use redis:, rediss:, valkey: or valkeys:.`)
  const secure = url.protocol === 'rediss:' || url.protocol === 'valkeys:'
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port === '' ? 6379 : Number(url.port)
  const db = url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0
  if (!Number.isInteger(db) || db < 0) throw respFailed(`Invalid database index in the cache URL path: ${JSON.stringify(url.pathname)}.`)
  const password = url.password === '' ? undefined : decodeURIComponent(url.password)
  const username = url.username === '' ? undefined : decodeURIComponent(url.username)

  let socket: Socket | undefined
  let ready: Promise<void> | undefined
  const pending: { resolve(value: RespValue): void; reject(error: unknown): void }[] = []
  const decoder = new RespDecoder()

  const failAll = (error: unknown): void => {
    for (const waiter of pending.splice(0)) waiter.reject(error)
    socket = undefined
    ready = undefined
  }

  const send = (target: Socket, args: readonly (string | number)[]): Promise<RespValue> =>
    new Promise((resolve, reject) => {
      pending.push({ resolve, reject })
      target.write(encodeCommand(args))
    })

  const open = (): Promise<void> => {
    ready ??= new Promise<void>((resolve, reject) => {
      const connection = secure ? tlsConnect({ host, port, servername: host }) : connect({ host, port })
      const timer = setTimeout(() => connection.destroy(respFailed(`Cache connection to ${host}:${port} timed out.`)), options.connectTimeoutMs ?? 5_000)
      connection.once(secure ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer)
        socket = connection
        const init: Promise<RespValue>[] = []
        if (password !== undefined) init.push(send(connection, username === undefined ? ['AUTH', password] : ['AUTH', username, password]))
        if (db !== 0) init.push(send(connection, ['SELECT', db]))
        Promise.all(init).then(
          (replies) => {
            const bad = replies.find((reply) => reply instanceof RespError)
            if (bad instanceof RespError) {
              // Never echo the password: report only the server's error class, and drop the half-open socket.
              connection.destroy()
              reject(respFailed(`The cache server rejected the handshake: ${bad.message.split(' ')[0] ?? 'ERR'}.`))
            } else {
              resolve()
            }
          },
          (error: unknown) => {
            connection.destroy()
            reject(error)
          },
        )
      })
      connection.on('data', (chunk: Buffer) => {
        decoder.push(chunk)
        for (let reply = decoder.next(); reply !== undefined; reply = decoder.next()) {
          const value = reply.value
          const kind = Array.isArray(value) ? value[0] : undefined
          if (options.onPush !== undefined && (kind === 'message' || kind === 'pmessage')) {
            options.onPush(value as readonly RespValue[])
            continue
          }
          pending.shift()?.resolve(value)
        }
      })
      connection.on('error', (error) => {
        clearTimeout(timer)
        const wrapped = respFailed(`Cache connection error: ${error.message}`, error)
        reject(wrapped)
        failAll(wrapped)
      })
      connection.on('close', () => failAll(respFailed('The cache connection closed.')))
    })
    return ready
  }

  return {
    async command(args) {
      await open()
      if (socket === undefined) throw respFailed('The cache connection closed.')
      const reply = await send(socket, args)
      if (reply instanceof RespError) throw respFailed(`Cache command ${String(args[0])} failed: ${reply.message}`)
      return reply
    },
    async close() {
      const current = socket
      if (current === undefined) return
      await new Promise<void>((resolve) => {
        current.once('close', () => resolve())
        current.end(encodeCommand(['QUIT']))
        setTimeout(() => current.destroy(), 1_000).unref()
      })
    },
  }
}
