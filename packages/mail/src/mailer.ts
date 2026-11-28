import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import { composeMail } from './compose.ts'
import type { ComposeOptions, Mailable, MailMessage, MailTransport, Mailer, SentMail } from './contracts.ts'

/** Defines a mailable: a function from data to a message. */
export function defineMail<D = void>(build: (data: D) => MailMessage): Mailable<D> {
  return { kind: 'mailable', build }
}

export interface MailerOptions extends ComposeOptions {
  readonly transport: MailTransport
}

/** A mailer over one transport. Every failure surfaces as FCT_E103. */
export function createMailer(options: MailerOptions): Mailer {
  const { transport, ...compose } = options
  return {
    async send(subject: MailMessage | Mailable<never>, data?: unknown): Promise<SentMail> {
      const message = 'kind' in subject && subject.kind === 'mailable' ? (subject as Mailable<unknown>).build(data) : (subject as MailMessage)
      const composed = composeMail(message, compose)
      try {
        return await transport.send(composed)
      } catch (error) {
        if (isFactoriaError(error) && error.code === 'FCT_E103') throw error
        throw new FactoriaError('FCT_E103', `Mail "${message.subject}" was not sent by the ${transport.name} transport: ${error instanceof Error ? error.message : String(error)}`, {
          meta: { transport: transport.name },
          expose: false,
          cause: error,
        })
      }
    },
  } as Mailer
}
