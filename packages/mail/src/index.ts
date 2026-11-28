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
