import { connect as netConnect } from 'node:net'
import type { Socket } from 'node:net'
import { hostname } from 'node:os'
import { connect as tlsConnect } from 'node:tls'
import type { TLSSocket } from 'node:tls'
import { FactoriaError } from '@factoria-js/core'
import type { ComposedMail, MailTransport, SentMail, SmtpOptions } from './contracts.ts'

interface Reply {
  readonly code: number
  readonly lines: readonly string[]
}

function failure(message: string, meta: Record<string, unknown>, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E103', message, { meta, expose: false, ...(cause === undefined ? {} : { cause }) })
}

/** Reads CRLF-separated SMTP replies (multi-line `250-…` / `250 …`) from one socket. */
class Wire {
  readonly socket: Socket | TLSSocket
  #buffer = ''
  #lines: string[] = []
  #waiter: { resolve: (reply: Reply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | undefined
  #error: Error | undefined
  readonly #timeoutMs: number
  readonly #describe: string

  constructor(socket: Socket | TLSSocket, timeoutMs: number, describe: string) {
    this.socket = socket
    this.#timeoutMs = timeoutMs
    this.#describe = describe
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.#buffer += chunk
      let index: number
      while ((index = this.#buffer.indexOf('\r\n')) !== -1) {
        const line = this.#buffer.slice(0, index)
        this.#buffer = this.#buffer.slice(index + 2)
        this.#lines.push(line)
      }
      this.#settle()
    })
    socket.on('error', (error) => this.#fail(error))
    socket.on('close', () => this.#fail(new Error('connection closed by the server')))
  }

  #fail(error: Error): void {
    this.#error ??= error
    if (this.#waiter !== undefined) {
      const { reject, timer } = this.#waiter
      clearTimeout(timer)
      this.#waiter = undefined
      reject(this.#error)
    }
  }

  #settle(): void {
    if (this.#waiter === undefined) return
    // A reply ends at the first line whose 4th char is a space (or that is only a code).
    const end = this.#lines.findIndex((line) => /^\d{3}( |$)/.test(line))
    if (end === -1) return
    const lines = this.#lines.splice(0, end + 1)
    const { resolve, timer } = this.#waiter
    clearTimeout(timer)
    this.#waiter = undefined
    resolve({ code: Number(lines[end]?.slice(0, 3)), lines })
  }

  read(): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (this.#error !== undefined && this.#lines.length === 0) return reject(this.#error)
      const timer = setTimeout(() => {
        this.#waiter = undefined
        reject(new Error(`timed out after ${this.#timeoutMs} ms waiting for ${this.#describe}`))
        this.socket.destroy()
      }, this.#timeoutMs)
      this.#waiter = { resolve, reject, timer }
      this.#settle()
    })
  }

  write(data: string): void {
    this.socket.write(data)
  }

  destroy(): void {
    this.socket.destroy()
  }
}

/** The capability keywords of an EHLO reply (every line after the greeting line). */
const capabilities = (reply: Reply): string[] => reply.lines.slice(1).map((line) => line.slice(4).toUpperCase())

/** Escapes lines starting with "." (RFC 5321 §4.5.2) and ends the data with CRLF.CRLF. */
export function dotStuff(raw: string): string {
  const body = raw.replace(/\r\n|\r|\n/g, '\r\n').replace(/^\./gm, '..')
  return `${body.endsWith('\r\n') ? body : `${body}\r\n`}.\r\n`
}

function openSocket(options: SmtpOptions, timeoutMs: number): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(failure(`Could not connect to ${options.host}:${options.port}: ${error.message}`, { host: options.host, port: options.port }, error))
    const timer = setTimeout(() => {
      socket.destroy()
      reject(failure(`Connecting to ${options.host}:${options.port} timed out after ${timeoutMs} ms.`, { host: options.host, port: options.port }))
    }, timeoutMs)
    const ready = (): void => {
      clearTimeout(timer)
      socket.off('error', onError)
      resolve(new Wire(socket, timeoutMs, 'the server'))
    }
    const socket: Socket | TLSSocket =
      options.secure === true
        ? tlsConnect({ host: options.host, port: options.port, servername: options.tls?.servername ?? options.host, ...options.tls }, ready)
        : netConnect({ host: options.host, port: options.port }, ready)
    socket.once('error', onError)
  })
}

/** SMTP over `node:net` / `node:tls`: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL FROM, RCPT TO, DATA. One connection per message. */
export function smtp(options: SmtpOptions): MailTransport {
  const timeoutMs = options.timeoutMs ?? 30_000
  const clientName = options.clientName ?? (hostname() || 'localhost')
  // NUL/CR/LF would move AUTH PLAIN field boundaries or inject SMTP commands. Checked here so
  // misconfiguration fails before any connection; the messages never name the value.
  const unsafe = /[\0\r\n]/
  if (options.auth !== undefined && (unsafe.test(options.auth.user) || unsafe.test(options.auth.pass))) {
    throw failure('SMTP auth user and pass must not contain NUL, CR or LF.', { host: options.host, port: options.port })
  }
  if (unsafe.test(clientName)) throw failure('SMTP clientName must not contain NUL, CR or LF.', { host: options.host, port: options.port })

  return {
    name: 'smtp',

    async send(mail: ComposedMail): Promise<SentMail> {
      let wire = await openSocket(options, timeoutMs)
      const meta = { host: options.host, port: options.port }
      const expect = async (command: string | undefined, accepted: readonly number[], what: string): Promise<Reply> => {
        if (command !== undefined) wire.write(`${command}\r\n`)
        let reply: Reply
        try {
          reply = await wire.read()
        } catch (error) {
          throw failure(`SMTP ${what} failed: ${error instanceof Error ? error.message : String(error)}`, meta, error)
        }
        if (!accepted.includes(reply.code)) {
          throw failure(`SMTP ${what} was rejected: ${reply.lines.join(' | ')}`, { ...meta, code: reply.code }, undefined)
        }
        return reply
      }

      try {
        await expect(undefined, [220], 'greeting')
        let caps = capabilities(await expect(`EHLO ${clientName}`, [250], 'EHLO'))
        let encrypted = options.secure === true

        if (!encrypted && (options.requireTLS === true || caps.includes('STARTTLS'))) {
          if (!caps.includes('STARTTLS')) throw failure('The server does not offer STARTTLS, and requireTLS is set.', meta)
          await expect('STARTTLS', [220], 'STARTTLS')
          const plain = wire.socket
          plain.removeAllListeners('data')
          plain.removeAllListeners('close')
          plain.removeAllListeners('error')
          const secured = await new Promise<TLSSocket>((resolve, reject) => {
            const socket = tlsConnect({ socket: plain, servername: options.tls?.servername ?? options.host, ...options.tls }, () => resolve(socket))
            socket.once('error', reject)
          }).catch((error: unknown) => {
            throw failure(`TLS handshake with ${options.host} failed: ${error instanceof Error ? error.message : String(error)}`, meta, error)
          })
          wire = new Wire(secured, timeoutMs, 'the server')
          encrypted = true
          caps = capabilities(await expect(`EHLO ${clientName}`, [250], 'EHLO after STARTTLS'))
        }

        if (options.auth !== undefined) {
          if (!encrypted && options.allowInsecureAuth !== true) {
            throw failure('Refusing to send credentials over an unencrypted connection. Use secure/STARTTLS or set allowInsecureAuth.', meta)
          }
          const mechanisms = caps.find((cap) => cap.startsWith('AUTH '))?.slice(5).split(' ') ?? []
          const { user, pass } = options.auth
          if (mechanisms.includes('PLAIN')) {
            await expect(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString('base64')}`, [235], 'AUTH PLAIN')
          } else if (mechanisms.includes('LOGIN')) {
            await expect('AUTH LOGIN', [334], 'AUTH LOGIN')
            await expect(Buffer.from(user).toString('base64'), [334], 'AUTH LOGIN user')
            await expect(Buffer.from(pass).toString('base64'), [235], 'AUTH LOGIN password')
          } else {
            throw failure(`The server offers no supported AUTH mechanism (PLAIN, LOGIN). It offers: ${mechanisms.join(', ') || 'none'}.`, meta)
          }
        }

        await expect(`MAIL FROM:<${mail.from}>`, [250], 'MAIL FROM')
        const accepted: string[] = []
        const rejected: string[] = []
        for (const recipient of mail.recipients) {
          wire.write(`RCPT TO:<${recipient}>\r\n`)
          const reply = await wire.read().catch((error: unknown) => {
            throw failure(`SMTP RCPT TO failed: ${error instanceof Error ? error.message : String(error)}`, meta, error)
          })
          if (reply.code === 250 || reply.code === 251) accepted.push(recipient)
          else rejected.push(`${recipient} (${reply.lines.join(' ')})`)
        }
        if (accepted.length === 0) throw failure(`The server rejected every recipient: ${rejected.join('; ')}`, { ...meta, rejected })

        await expect('DATA', [354], 'DATA')
        wire.write(dotStuff(mail.raw))
        const done = await expect(undefined, [250], 'message body')
        wire.write('QUIT\r\n')
        return { messageId: mail.messageId, accepted, response: done.lines.join(' ') }
      } finally {
        wire.destroy()
      }
    },
  }
}
