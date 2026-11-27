import assert from 'node:assert/strict'
import type { ComposedMail, FakeMailTransport, MailMessage, MailTransport, SentMail } from './contracts.ts'

/** Writes each message to `write` (default `console.log`) instead of sending it. For local development. */
export function log(write: (text: string) => void = (text) => console.log(text)): MailTransport {
  return {
    name: 'log',
    send(mail: ComposedMail): Promise<SentMail> {
      write(`--- mail ${mail.messageId} (envelope ${mail.from} -> ${mail.recipients.join(', ')}) ---\n${mail.raw}\n--- end mail ---`)
      return Promise.resolve({ messageId: mail.messageId, accepted: mail.recipients, response: 'logged' })
    },
  }
}

/** Records messages in memory. No network. `assertSent(predicate)` throws when none matches. */
export function fake(): FakeMailTransport {
  const sent: ComposedMail[] = []
  const matching = (predicate?: (message: MailMessage) => boolean): ComposedMail[] => sent.filter((mail) => predicate === undefined || predicate(mail.message))
  return {
    name: 'fake',
    get sent() {
      return sent
    },
    send(mail) {
      sent.push(mail)
      return Promise.resolve({ messageId: mail.messageId, accepted: mail.recipients, response: 'fake' })
    },
    assertSent(predicate) {
      assert.ok(matching(predicate).length > 0, `Expected a mail to be sent, but none matched (sent: ${sent.map((mail) => mail.message.subject).join(', ') || 'none'}).`)
    },
    assertNotSent(predicate) {
      assert.equal(matching(predicate).length, 0, 'Expected no matching mail to be sent, but one was.')
    },
    assertNothingSent() {
      assert.equal(sent.length, 0, `Expected no mail to be sent, but ${sent.length} were.`)
    },
  }
}
