import { definePlugin } from '@factoria-js/core'
import type { ComposeOptions, Mailer, MailTransport } from './contracts.ts'
import { createMailer } from './mailer.ts'

declare module '@factoria-js/core' {
  interface ContainerBindings {
    mail: Mailer
  }
}

/** Configuration of `mail()`. */
export interface MailConfig extends ComposeOptions {
  /** `smtp(...)`, `log()` or `fake()`. */
  readonly transport: MailTransport
}

const mailPlugin = definePlugin<MailConfig>({
  name: '@factoria-js/mail',
  register({ container, config }) {
    container.singleton('mail', () => {
      const mailer = createMailer(config)
      return Object.assign(mailer, { [Symbol.asyncDispose]: () => config.transport.close?.() ?? Promise.resolve() })
    })
  },
})

/** The `@factoria-js/mail` plugin: binds `'mail'` (the {@link Mailer}). */
export function mail(config: MailConfig) {
  return mailPlugin(config)
}
