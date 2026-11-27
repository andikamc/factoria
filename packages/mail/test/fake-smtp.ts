/** A minimal in-process SMTP server on node:net (port 0) that records what a client sent. */
import { createServer } from 'node:net'
import type { AddressInfo, Server, Socket } from 'node:net'

export interface Received {
  readonly commands: readonly string[]
  readonly from: string
  readonly recipients: readonly string[]
  /** The DATA section exactly as on the wire (still dot-stuffed), without the terminating ".". */
  readonly wireData: string
  /** The DATA section after removing dot-stuffing. */
  readonly data: string
  readonly authenticated: boolean
}

export interface FakeSmtp {
  readonly port: number
  readonly messages: Received[]
  close(): Promise<void>
}

export interface FakeSmtpOptions {
  /** Advertise AUTH mechanisms; the server accepts user/pass "user"/"secret". */
  readonly auth?: readonly ('PLAIN' | 'LOGIN')[]
  /** Reject these recipients with 550. */
  readonly rejectRecipients?: readonly string[]
}

export async function startFakeSmtp(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const messages: Received[] = []
  const sockets = new Set<Socket>()
  const server: Server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    const commands: string[] = []
    let from = ''
    let recipients: string[] = []
    let data: string[] | undefined
    let authenticated = false
    let authStep: 'user' | 'pass' | undefined
    let buffer = ''
    const reply = (text: string): void => { socket.write(`${text}\r\n`) }
    reply('220 fake.smtp ESMTP ready')

    const line = (text: string): void => {
      if (data !== undefined) {
        if (text === '.') {
          const wire = data.join('\r\n')
          messages.push({
            commands: [...commands],
            from,
            recipients: [...recipients],
            wireData: wire,
            data: data.map((entry) => (entry.startsWith('..') ? entry.slice(1) : entry)).join('\r\n'),
            authenticated,
          })
          data = undefined
          reply('250 2.0.0 queued as FAKE1')
        } else data.push(text)
        return
      }
      if (authStep === 'user') { authStep = 'pass'; reply('334 UGFzc3dvcmQ6'); return }
      if (authStep === 'pass') {
        authStep = undefined
        authenticated = Buffer.from(text, 'base64').toString() === 'secret'
        reply(authenticated ? '235 2.7.0 ok' : '535 5.7.8 bad credentials')
        return
      }
      commands.push(text.split(' ')[0]?.toUpperCase() ?? '')
      const upper = text.toUpperCase()
      if (upper.startsWith('EHLO')) {
        const lines = ['250-fake.smtp', '250-8BITMIME']
        if (options.auth !== undefined) lines.push(`250-AUTH ${options.auth.join(' ')}`)
        lines.push('250 SIZE 10485760')
        socket.write(`${lines.join('\r\n')}\r\n`)
      } else if (upper.startsWith('AUTH PLAIN ')) {
        const [, user, pass] = Buffer.from(text.slice(11), 'base64').toString().split('\0')
        authenticated = user === 'user' && pass === 'secret'
        reply(authenticated ? '235 2.7.0 ok' : '535 5.7.8 bad credentials')
      } else if (upper === 'AUTH LOGIN') {
        authStep = 'user'
        reply('334 VXNlcm5hbWU6')
      } else if (upper.startsWith('MAIL FROM:')) {
        from = text.slice(10).replace(/[<>]/g, '')
        recipients = []
        reply('250 ok')
      } else if (upper.startsWith('RCPT TO:')) {
        const address = text.slice(8).replace(/[<>]/g, '')
        if (options.rejectRecipients?.includes(address)) reply('550 5.1.1 no such user')
        else { recipients.push(address); reply('250 ok') }
      } else if (upper === 'DATA') {
        data = []
        reply('354 end with <CRLF>.<CRLF>')
      } else if (upper === 'QUIT') {
        reply('221 bye')
        socket.end()
      } else reply('502 not implemented')
    }

    socket.on('data', (chunk: string) => {
      buffer += chunk
      let index: number
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const text = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        line(text)
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    port: (server.address() as AddressInfo).port,
    messages,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}
