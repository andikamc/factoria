/**
 * Public contracts for `@factoria-js/mail`.
 */

/** `"ada@example.com"` or `{ name: 'Ada', address: 'ada@example.com' }`. */
export type MailAddress = string | { readonly name?: string; readonly address: string }

/** A message to send. At least one of `text` and `html` is required. */
export interface MailMessage {
  /** Falls back to the mailer's default `from`. */
  readonly from?: MailAddress
  readonly to: MailAddress | readonly MailAddress[]
  readonly cc?: MailAddress | readonly MailAddress[]
  /** Receives the message but is never written to the headers. */
  readonly bcc?: MailAddress | readonly MailAddress[]
  readonly replyTo?: MailAddress
  readonly subject: string
  readonly text?: string
  readonly html?: string
  /** Extra headers. Names and values must not contain line breaks. */
  readonly headers?: Readonly<Record<string, string>>
}

/** A reusable message built from data. */
export interface Mailable<D = void> {
  readonly kind: 'mailable'
  build(data: D): MailMessage
}

/** A message ready for a transport: wire format plus envelope. */
export interface ComposedMail {
  readonly messageId: string
  /** Envelope sender (`MAIL FROM`). */
  readonly from: string
  /** Envelope recipients (`RCPT TO`): to, cc and bcc. */
  readonly recipients: readonly string[]
  /** RFC 5322 message with CRLF line endings. */
  readonly raw: string
  /** The message it was composed from. */
  readonly message: MailMessage
}

export interface SentMail {
  readonly messageId: string
  readonly accepted: readonly string[]
  /** Server reply to the end of DATA, or a transport note. */
  readonly response: string
}

export interface MailTransport {
  readonly name: string
  send(mail: ComposedMail): Promise<SentMail>
  close?(): Promise<void>
}

export interface Mailer {
  send(message: MailMessage): Promise<SentMail>
  send<D>(mailable: Mailable<D>, data: D): Promise<SentMail>
}

export type MailEncoding = 'base64' | 'quoted-printable'

export interface ComposeOptions {
  readonly from?: MailAddress
  readonly encoding?: MailEncoding
  /** Domain of the generated Message-ID. Default: the sender's domain. */
  readonly messageIdDomain?: string
  readonly now?: () => Temporal.Instant
}

export interface SmtpOptions {
  readonly host: string
  readonly port: number
  /** Implicit TLS (port 465). With `false`, STARTTLS is used when the server offers it. */
  readonly secure?: boolean
  /** Fail instead of sending in clear text when STARTTLS is unavailable. */
  readonly requireTLS?: boolean
  readonly auth?: { readonly user: string; readonly pass: string }
  /** Permit AUTH over an unencrypted connection. Default false: credentials are never sent in clear text. */
  readonly allowInsecureAuth?: boolean
  /** Name sent in EHLO. Default: the machine's hostname. */
  readonly clientName?: string
  /** Connection and per-command timeout in ms. Default 30 000. */
  readonly timeoutMs?: number
  /** Passed to `tls.connect` (e.g. `ca`, `rejectUnauthorized`). */
  readonly tls?: {
    readonly ca?: string | Buffer
    readonly rejectUnauthorized?: boolean
    readonly servername?: string
  }
}

export interface FakeMailTransport extends MailTransport {
  readonly sent: readonly ComposedMail[]
  assertSent(predicate?: (message: MailMessage) => boolean): void
  assertNotSent(predicate?: (message: MailMessage) => boolean): void
  assertNothingSent(): void
}
