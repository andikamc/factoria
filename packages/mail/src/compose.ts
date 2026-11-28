import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { FactoriaError } from '@factoria-js/core'
import type { ComposeOptions, ComposedMail, MailAddress, MailEncoding, MailMessage } from './contracts.ts'

const CRLF = '\r\n'

function invalid(message: string, meta: Record<string, unknown> = {}): FactoriaError {
  return new FactoriaError('FCT_E103', message, { meta, expose: false })
}

/** Rejects CR/LF/NUL, which would let a value inject extra headers or SMTP commands. */
function clean(value: string, what: string): string {
  if (/[\r\n\0]/.test(value)) throw invalid(`Mail ${what} must not contain line breaks.`, { field: what })
  return value
}

function listOf(value: MailAddress | readonly MailAddress[] | undefined): readonly MailAddress[] {
  if (value === undefined) return []
  return typeof value === 'string' || 'address' in value ? [value as MailAddress] : (value as readonly MailAddress[])
}

/** Splits an address into display name and bare address. */
function split(address: MailAddress): { name: string | undefined; address: string } {
  if (typeof address !== 'string') return { name: address.name, address: clean(address.address.trim(), 'address') }
  const match = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(address)
  if (match !== null) return { name: (match[1] ?? '').replace(/^"(.*)"$/, '$1') || undefined, address: clean((match[2] ?? '').trim(), 'address') }
  return { name: undefined, address: clean(address.trim(), 'address') }
}

const ADDRESS = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+$/

export function bareAddress(address: MailAddress): string {
  const { address: bare } = split(address)
  if (!ADDRESS.test(bare)) throw invalid(`"${bare}" is not a valid email address.`, { address: bare })
  return bare
}

const base64Chunks = (bytes: Uint8Array, width = 76): string => (Buffer.from(bytes).toString('base64').match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(CRLF)

/** RFC 2047 encoded-word(s) for a header value; ASCII text is returned untouched. */
export function encodeHeaderWord(text: string): string {
  clean(text, 'header')
  if (/^[\x20-\x7e]*$/.test(text)) return text
  const words: string[] = []
  let current = ''
  // `=?UTF-8?B?` + `?=` is 12 chars; 75 total leaves 63 chars = 45 raw bytes per word.
  for (const char of text) {
    if (Buffer.byteLength(current + char) > 45) {
      words.push(current)
      current = ''
    }
    current += char
  }
  if (current !== '') words.push(current)
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString('base64')}?=`).join(`${CRLF} `)
}

function formatAddress(address: MailAddress): string {
  const { name, address: raw } = split(address)
  const bare = bareAddress(raw)
  if (name === undefined || name === '') return bare
  clean(name, 'display name')
  const label = /^[\x20-\x7e]*$/.test(name) ? (/^[\w ]+$/.test(name) ? name : `"${name.replace(/(["\\])/g, '\\$1')}"`) : encodeHeaderWord(name)
  return `${label} <${bare}>`
}

const two = (value: number): string => String(value).padStart(2, '0')

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/** RFC 5322 date-time in UTC, e.g. `Wed, 04 Nov 2026 07:34:16 +0000`. */
export function formatDate(instant: Temporal.Instant): string {
  const utc = instant.toZonedDateTimeISO('UTC')
  return `${WEEKDAYS[utc.dayOfWeek - 1]}, ${two(utc.day)} ${MONTHS[utc.month - 1]} ${utc.year} ${two(utc.hour)}:${two(utc.minute)}:${two(utc.second)} +0000`
}

/** Quoted-printable (RFC 2045) of UTF-8 text, CRLF line breaks, lines at most 76 chars. */
export function encodeQuotedPrintable(text: string): string {
  const lines = text.replace(/\r\n|\r|\n/g, '\n').split('\n')
  const out: string[] = []
  for (const line of lines) {
    const bytes = Buffer.from(line)
    let current = ''
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i] as number
      const trailingSpace = (byte === 0x20 || byte === 0x09) && i === bytes.length - 1
      const printable = (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 0x20 || byte === 0x09) && !trailingSpace)
      const piece = printable ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
      // Keep room for the soft-break "=" on every line that continues.
      if (current.length + piece.length > 75) {
        out.push(`${current}=`)
        current = ''
      }
      current += piece
    }
    out.push(current)
  }
  return out.join(CRLF)
}

function encodeBody(text: string, encoding: MailEncoding): string {
  const normalized = text.replace(/\r\n|\r|\n/g, CRLF)
  return encoding === 'base64' ? base64Chunks(Buffer.from(normalized)) : encodeQuotedPrintable(normalized)
}

function part(type: 'text/plain' | 'text/html', body: string, encoding: MailEncoding): string {
  return [`Content-Type: ${type}; charset=utf-8`, `Content-Transfer-Encoding: ${encoding}`, '', encodeBody(body, encoding)].join(CRLF)
}

/** Builds the RFC 5322 / MIME message and the SMTP envelope. Throws FCT_E103 on an invalid message. */
export function composeMail(message: MailMessage, options: ComposeOptions = {}): ComposedMail {
  const from = message.from ?? options.from
  if (from === undefined) throw invalid('A mail needs a sender: set `from` on the message or on the mailer.')
  const to = listOf(message.to)
  if (to.length === 0) throw invalid('A mail needs at least one recipient in `to`.')
  if (message.text === undefined && message.html === undefined) throw invalid('A mail needs a `text` or an `html` body.')

  const encoding = options.encoding ?? 'quoted-printable'
  const envelopeFrom = bareAddress(from)
  const recipients = [...to, ...listOf(message.cc), ...listOf(message.bcc)].map(bareAddress)
  const domain = options.messageIdDomain ?? envelopeFrom.split('@')[1] ?? hostname()
  const messageId = `<${randomUUID()}@${clean(domain, 'Message-ID domain')}>`

  const headers: string[] = [
    `From: ${formatAddress(from)}`,
    `To: ${to.map(formatAddress).join(', ')}`,
  ]
  const cc = listOf(message.cc)
  if (cc.length > 0) headers.push(`Cc: ${cc.map(formatAddress).join(', ')}`)
  if (message.replyTo !== undefined) headers.push(`Reply-To: ${formatAddress(message.replyTo)}`)
  headers.push(`Subject: ${encodeHeaderWord(message.subject)}`)
  headers.push(`Date: ${formatDate((options.now ?? Temporal.Now.instant)())}`)
  headers.push(`Message-ID: ${messageId}`)
  headers.push('MIME-Version: 1.0')
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name)) throw invalid(`"${name}" is not a valid header name.`, { header: name })
    headers.push(`${name}: ${encodeHeaderWord(value)}`)
  }

  let body: string
  if (message.text !== undefined && message.html !== undefined) {
    const boundary = `fct_${randomUUID().replaceAll('-', '')}`
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    body = [`--${boundary}`, part('text/plain', message.text, encoding), `--${boundary}`, part('text/html', message.html, encoding), `--${boundary}--`, ''].join(CRLF)
  } else if (message.html !== undefined) {
    headers.push('Content-Type: text/html; charset=utf-8', `Content-Transfer-Encoding: ${encoding}`)
    body = encodeBody(message.html, encoding)
  } else {
    headers.push('Content-Type: text/plain; charset=utf-8', `Content-Transfer-Encoding: ${encoding}`)
    body = encodeBody(message.text ?? '', encoding)
  }

  return { messageId, from: envelopeFrom, recipients, raw: headers.join(CRLF) + CRLF + CRLF + body, message }
}
