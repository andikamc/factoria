import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'
import { composeMail, createMailer, defineMail, dotStuff, encodeHeaderWord, encodeQuotedPrintable, fake, log, mail, smtp } from '../src/index.ts'
import { startFakeSmtp } from './fake-smtp.ts'

const code = (error: unknown): boolean => isFactoriaError(error) && error.code === 'FCT_E103'
const fixedNow = (): Temporal.Instant => Temporal.Instant.from('2026-11-04T07:34:16Z')

describe('compose', () => {
  it('builds RFC 5322 headers with Message-ID, Date and a UTF-8 subject (RFC 2047)', () => {
    const composed = composeMail(
      { from: { name: 'Factoria', address: 'noreply@factoria.id' }, to: ['ada@example.com', { name: 'Budi Santoso', address: 'budi@example.com' }], cc: 'cc@example.com', bcc: 'hidden@example.com', subject: 'Halo dunia ✓', text: 'hi' },
      { now: fixedNow },
    )
    const [head] = composed.raw.split('\r\n\r\n')
    assert.match(head ?? '', /^From: Factoria <noreply@factoria\.id>\r\nTo: ada@example\.com, Budi Santoso <budi@example\.com>\r\nCc: cc@example\.com\r\nSubject: =\?UTF-8\?B\?/)
    assert.match(head ?? '', /\r\nDate: Wed, 04 Nov 2026 07:34:16 \+0000\r\n/)
    assert.match(head ?? '', /\r\nMessage-ID: <[0-9a-f-]{36}@factoria\.id>\r\n/)
    assert.match(head ?? '', /MIME-Version: 1\.0/)
    assert.ok(!/hidden@example\.com/.test(composed.raw), 'bcc never appears in headers')
    assert.deepEqual(composed.recipients, ['ada@example.com', 'budi@example.com', 'cc@example.com', 'hidden@example.com'])
    assert.equal(composed.from, 'noreply@factoria.id')
    const decoded = /Subject: (=\?UTF-8\?B\?[^?]+\?=)/.exec(head ?? '')?.[1]
    assert.equal(Buffer.from((decoded ?? '').slice(10, -2), 'base64').toString(), 'Halo dunia ✓')
  })

  it('builds multipart/alternative with quoted-printable or base64', () => {
    const qp = composeMail({ from: 'a@x.id', to: 'b@x.id', subject: 's', text: 'caf\u00e9 plain', html: '<p>caf\u00e9</p>' }, { now: fixedNow })
    assert.match(qp.raw, /Content-Type: multipart\/alternative; boundary="fct_[0-9a-f]+"/)
    assert.match(qp.raw, /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\ncaf=C3=A9 plain/)
    assert.match(qp.raw, /Content-Type: text\/html; charset=utf-8/)
    assert.match(qp.raw, /--\r\n$/)

    const b64 = composeMail({ from: 'a@x.id', to: 'b@x.id', subject: 's', html: '<p>hi</p>' }, { encoding: 'base64' })
    assert.match(b64.raw, /Content-Type: text\/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n/)
    assert.ok(b64.raw.endsWith(Buffer.from('<p>hi</p>').toString('base64')))
  })

  it('wraps long encoded lines at 76 characters', () => {
    const encoded = encodeQuotedPrintable('é'.repeat(200))
    for (const line of encoded.split('\r\n')) assert.ok(line.length <= 76, `${line.length}`)
    assert.equal(Buffer.from(encoded.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1').toString('utf8'), 'é'.repeat(200))
    for (const word of encodeHeaderWord('é'.repeat(100)).split('\r\n ')) assert.ok(word.length <= 75)
  })

  it('refuses header injection and incomplete messages with FCT_E103', () => {
    assert.throws(() => composeMail({ from: 'a@x.id', to: 'b@x.id', subject: 'x\r\nBcc: evil@x.id', text: 't' }), code)
    assert.throws(() => composeMail({ from: 'a@x.id', to: 'b@x.id\r\nRCPT TO:<evil@x.id>', subject: 'x', text: 't' }), code)
    assert.throws(() => composeMail({ from: 'a@x.id', to: 'not-an-address', subject: 'x', text: 't' }), code)
    assert.throws(() => composeMail({ to: 'b@x.id', subject: 'x', text: 't' }), code)
    assert.throws(() => composeMail({ from: 'a@x.id', to: [], subject: 'x', text: 't' }), code)
    assert.throws(() => composeMail({ from: 'a@x.id', to: 'b@x.id', subject: 'x' }), code)
    assert.throws(() => composeMail({ from: 'a@x.id', to: 'b@x.id', subject: 'x', text: 't', headers: { 'Bad Name': 'v' } }), code)
  })
})

describe('fake and log transports', () => {
  it('asserts a mail was sent without any network access', async () => {
    const transport = fake()
    const mailer = createMailer({ transport, from: 'noreply@factoria.id' })
    transport.assertNothingSent()
    const welcome = defineMail<{ name: string }>((data) => ({ to: 'ada@example.com', subject: `Welcome ${data.name}`, text: 'hello' }))
    const sent = await mailer.send(welcome, { name: 'Ada' })
    assert.match(sent.messageId, /^<.+@factoria\.id>$/)
    transport.assertSent((message) => message.subject === 'Welcome Ada')
    assert.throws(() => transport.assertSent((message) => message.subject === 'other'))
    assert.throws(() => transport.assertNotSent((message) => message.subject === 'Welcome Ada'))
  })

  it('log writes the raw message', async () => {
    const lines: string[] = []
    await createMailer({ transport: log((text) => lines.push(text)), from: 'a@x.id' }).send({ to: 'b@x.id', subject: 'logged', text: 'body' })
    assert.match(lines.join(''), /Subject: logged/)
  })

  it('wraps transport failures as FCT_E103 with the cause', async () => {
    const boom = new Error('relay down')
    const mailer = createMailer({ from: 'a@x.id', transport: { name: 'broken', send: () => Promise.reject(boom) } })
    await assert.rejects(mailer.send({ to: 'b@x.id', subject: 's', text: 't' }), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E103' && error.cause === boom)
  })
})

describe('mail plugin', () => {
  it('binds mail to the configured transport', async () => {
    const transport = fake()
    await using test = await createTestApp({ plugins: [mail({ transport, from: 'noreply@factoria.id' })] })
    await test.app.container.make('mail').send({ to: 'ada@example.com', subject: 'Plugin', text: 'x' })
    transport.assertSent((message) => message.subject === 'Plugin')
  })
})

describe('smtp transport', () => {
  it('dot-stuffs lines that start with a dot', () => {
    assert.equal(dotStuff('a\r\n.b\r\n..c\r\n'), 'a\r\n..b\r\n...c\r\n.\r\n')
    assert.equal(dotStuff('.only'), '..only\r\n.\r\n')
  })

  it('delivers to an in-process server with envelope, headers and dot-stuffing', async () => {
    const server = await startFakeSmtp()
    try {
      const mailer = createMailer({ from: 'noreply@factoria.id', transport: smtp({ host: '127.0.0.1', port: server.port, clientName: 'tester.local', timeoutMs: 5_000 }) })
      const sent = await mailer.send({
        to: ['ada@example.com'],
        bcc: 'audit@example.com',
        subject: 'Invoice ✓',
        text: 'line one\n.starts with a dot\n..two dots\nend',
      })
      assert.equal(server.messages.length, 1)
      const [received] = server.messages
      assert.deepEqual(received?.commands, ['EHLO', 'MAIL', 'RCPT', 'RCPT', 'DATA'])
      assert.equal(received?.from, 'noreply@factoria.id')
      assert.deepEqual(received?.recipients, ['ada@example.com', 'audit@example.com'])
      assert.deepEqual(sent.accepted, ['ada@example.com', 'audit@example.com'])
      assert.match(sent.response, /queued as FAKE1/)

      // On the wire the body lines are stuffed; the server removes the stuffing again.
      assert.match(received?.wireData ?? '', /\r\n\.\.starts with a dot\r\n/)
      assert.match(received?.wireData ?? '', /\r\n\.\.\.two dots\r\n/)
      assert.match(received?.data ?? '', /\r\n\.starts with a dot\r\n/)
      assert.match(received?.data ?? '', /\r\n\.\.two dots\r\n/)

      const [head] = (received?.data ?? '').split('\r\n\r\n')
      assert.match(head ?? '', /^From: noreply@factoria\.id\r\nTo: ada@example\.com\r\nSubject: =\?UTF-8\?B\?/)
      assert.ok((head ?? '').includes(`Message-ID: ${sent.messageId}`))
      assert.match(head ?? '', /\r\nDate: \w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000\r\n/)
      assert.ok(!/audit@example\.com/.test(received?.data ?? ''), 'bcc is envelope only')
    } finally {
      await server.close()
    }
  })

  it('authenticates with PLAIN, falls back to LOGIN, and refuses clear-text auth by default', async () => {
    const plain = await startFakeSmtp({ auth: ['PLAIN', 'LOGIN'] })
    const login = await startFakeSmtp({ auth: ['LOGIN'] })
    try {
      const message = { from: 'a@x.id', to: 'b@x.id', subject: 's', text: 't' } as const
      const auth = { user: 'user', pass: 'secret' }
      await createMailer({ transport: smtp({ host: '127.0.0.1', port: plain.port, auth, allowInsecureAuth: true, timeoutMs: 5_000 }) }).send(message)
      assert.equal(plain.messages[0]?.authenticated, true)
      await createMailer({ transport: smtp({ host: '127.0.0.1', port: login.port, auth, allowInsecureAuth: true, timeoutMs: 5_000 }) }).send(message)
      assert.equal(login.messages[0]?.authenticated, true)

      await assert.rejects(
        createMailer({ transport: smtp({ host: '127.0.0.1', port: plain.port, auth, timeoutMs: 5_000 }) }).send(message),
        (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E103' && /unencrypted/.test(error.message),
      )
      await assert.rejects(
        createMailer({ transport: smtp({ host: '127.0.0.1', port: plain.port, auth: { user: 'user', pass: 'wrong' }, allowInsecureAuth: true, timeoutMs: 5_000 }) }).send(message),
        (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E103' && /535/.test(error.message),
      )
    } finally {
      await plain.close()
      await login.close()
    }
  })

  it('refuses NUL, CR or LF in auth credentials and clientName at construction with FCT_E103, without echoing the password', () => {
    const base = { host: '127.0.0.1', port: 1, allowInsecureAuth: true } as const
    for (const options of [
      { ...base, auth: { user: 'us\0er', pass: 'hunter2' } },
      { ...base, auth: { user: 'user', pass: 'hun\0ter2' } },
      { ...base, auth: { user: 'user', pass: 'hunter2\r\nRSET' } },
      { ...base, clientName: 'evil\r\nRCPT TO:<x@x.id>' },
      { ...base, clientName: 'evil\nMAIL' },
    ] satisfies Parameters<typeof smtp>[0][]) {
      assert.throws(() => smtp(options), (error: unknown) => code(error) && !/hunter2/.test((error as Error).message))
    }
  })

  it('requireTLS fails when the server has no STARTTLS; rejected recipients and dead ports are FCT_E103', async () => {
    const server = await startFakeSmtp({ rejectRecipients: ['gone@example.com'] })
    const port = server.port
    try {
      const message = { from: 'a@x.id', subject: 's', text: 't' } as const
      await assert.rejects(createMailer({ transport: smtp({ host: '127.0.0.1', port, requireTLS: true, timeoutMs: 5_000 }) }).send({ ...message, to: 'b@x.id' }), (error: unknown) => code(error) && /STARTTLS/.test((error as Error).message))
      await assert.rejects(createMailer({ transport: smtp({ host: '127.0.0.1', port, timeoutMs: 5_000 }) }).send({ ...message, to: 'gone@example.com' }), (error: unknown) => code(error) && /rejected every recipient/.test((error as Error).message))
      // A partial rejection still delivers to the accepted recipient.
      const partial = await createMailer({ transport: smtp({ host: '127.0.0.1', port, timeoutMs: 5_000 }) }).send({ ...message, to: ['gone@example.com', 'ok@example.com'] })
      assert.deepEqual(partial.accepted, ['ok@example.com'])
    } finally {
      await server.close()
    }
    await assert.rejects(
      createMailer({ transport: smtp({ host: '127.0.0.1', port, timeoutMs: 2_000 }) }).send({ from: 'a@x.id', to: 'b@x.id', subject: 's', text: 't' }),
      (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E103',
    )
  })
})
