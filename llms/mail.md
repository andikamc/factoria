# @factoria-js/mail

- **Version**: `1.3.0`
- **Directory**: `packages/mail`
- **Description**: Factoria mail: mailables, SMTP (node:net/tls), log and fake transports

## README

# @factoria-js/mail

Send mail through SMTP (written on `node:net` / `node:tls`, no dependencies), a log transport, or a fake for tests. Every failure is FCT_E103.

## Send

```ts
import { defineMail, mail, smtp } from '@factoria-js/mail'

export const welcome = defineMail<{ name: string; email: string }>((user) => ({
  to: { name: user.name, address: user.email },
  subject: `Welcome, ${user.name} ✓`,
  text: `Hello ${user.name}`,
  html: `<p>Hello <b>${user.name}</b></p>`,
}))

export const plugins = [
  mail({
    from: { name: 'Factoria', address: 'noreply@factoria.id' },
    transport: smtp({
      host: 'smtp.example.com',
      port: 587,
      requireTLS: true, // STARTTLS or fail; never falls back to clear text
      auth: { user: 'apikey', pass: process.env.SMTP_PASSWORD! },
    }),
  }),
]
```

Then `await app.container.make('mail').send(welcome, { name: 'Ada', email: 'ada@example.com' })`, or pass a plain message: `send({ to, cc, bcc, replyTo, subject, text, html, headers })`.

What goes on the wire: `From`, `To`, `Cc`, `Subject` (RFC 2047 encoded when not ASCII), `Date`, a generated `Message-ID`, `MIME-Version`, and `multipart/alternative` when both `text` and `html` are given. Bodies are quoted-printable by default; `base64` is available through the `encoding` option. `bcc` only reaches the envelope. Header values with line breaks, and invalid addresses, are refused before anything is sent.

SMTP: EHLO, STARTTLS (or implicit TLS with `secure: true`), AUTH PLAIN then LOGIN, `MAIL FROM`, `RCPT TO` (a partial rejection still delivers to the accepted recipients), and `DATA` with dot-stuffing. Credentials are never sent over an unencrypted connection unless you set `allowInsecureAuth`. `smtp()` refuses, when it is created, an `auth.user` or `auth.pass` containing NUL, CR or LF, and a `clientName` containing them (FCT_E103); the message never contains the value.

## Test without a network

```ts
import { createMailer, fake } from '@factoria-js/mail'

const transport = fake()
const mailer = createMailer({ transport, from: 'noreply@factoria.id' })

await mailer.send({ to: 'ada@example.com', subject: 'Receipt', text: 'Thanks' })

transport.assertSent((message) => message.subject === 'Receipt')
transport.assertNotSent((message) => message.subject === 'Other')
```

`log()` prints each raw message instead of sending it, for local development.

## Public entry point

`packages/mail/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/mail`: mailables, an SMTP transport on `node:net`/`node:tls`,
 * a log transport and a fake with assertions.
 */
export type * from './contracts.ts'
export { composeMail, encodeHeaderWord, encodeQuotedPrintable, formatDate } from './compose.ts'
export { createMailer, defineMail } from './mailer.ts'
export type { MailerOptions } from './mailer.ts'
export { mail } from './plugin.ts'
export type { MailConfig } from './plugin.ts'
export { dotStuff, smtp } from './smtp.ts'
export { fake, log } from './transports.ts'
```
