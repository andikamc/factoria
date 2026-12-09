import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { isFactoriaError } from '@factoria-js/core'
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { fake as fakeMail, mail } from '@factoria-js/mail'
import { queue } from '@factoria-js/queue'
import { createTestApp } from '@factoria-js/testing'
import { defineNotification, notifications } from '../src/index.ts'
import type { Notifiable } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fct-notifications-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const dbConfig = (name: string) => defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, `${name}.sqlite`) }) } })

interface User extends Notifiable {
  readonly name: string
}
const ada: User = { id: 1, email: 'ada@example.com', name: 'Ada' }
const budi: User = { id: 2, name: 'Budi' }

const invoicePaid = defineNotification<User>({
  type: 'invoice.paid',
  via: (user) => (user.email === undefined ? ['database'] : ['mail', 'database']),
  toMail: (user) => ({ subject: `Thanks ${user.name}`, text: 'Your invoice was paid.' }),
  toDatabase: (user) => ({ message: `Invoice paid by ${user.name}` }),
})

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('notifications', () => {
  it('one notification reaches mail (fake) and the database inbox', async () => {
    const transport = fakeMail()
    await using test = await createTestApp({
      plugins: [database(dbConfig('inline')), mail({ transport, from: 'noreply@factoria.id' }), notifications()],
    })
    const service = test.app.container.make('notifications')
    await service.notify(ada, invoicePaid)

    transport.assertSent((message) => message.subject === 'Thanks Ada')
    assert.deepEqual(transport.sent[0]?.recipients, ['ada@example.com'], 'the draft defaults to the notifiable email')
    const inbox = await service.unread(ada)
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0]?.type, 'invoice.paid')
    assert.deepEqual(inbox[0]?.data, { message: 'Invoice paid by Ada' })
    assert.equal(inbox[0]?.readAt, null)
  })

  it('unread / markAsRead / markAllAsRead only touch the right user', async () => {
    await using test = await createTestApp({
      plugins: [database(dbConfig('inbox')), mail({ transport: fakeMail(), from: 'a@x.id' }), notifications()],
    })
    const service = test.app.container.make('notifications')
    await service.notify(ada, invoicePaid)
    await service.notify(ada, invoicePaid)
    await service.notify(budi, invoicePaid)

    const [first, second] = await service.unread(ada)
    assert.equal((await service.unread(ada)).length, 2)
    assert.equal(await service.markAsRead(first?.id ?? ''), true)
    assert.equal(await service.markAsRead(first?.id ?? ''), false, 'already read')
    assert.equal(await service.markAsRead('no-such-id'), false)
    assert.deepEqual((await service.unread(ada)).map((entry) => entry.id), [second?.id])
    assert.equal((await service.all(ada)).length, 2)
    assert.ok((await service.all(ada)).find((entry) => entry.id === first?.id)?.readAt instanceof Temporal.Instant)

    assert.equal(await service.markAllAsRead(ada), 1)
    assert.equal((await service.unread(ada)).length, 0)
    assert.equal((await service.unread(budi)).length, 1, 'other users are untouched')
  })

  it('skips mail for a user without email via `via`, and errors clearly when forced', async () => {
    const transport = fakeMail()
    await using test = await createTestApp({
      plugins: [database(dbConfig('noemail')), mail({ transport, from: 'a@x.id' }), notifications()],
    })
    const service = test.app.container.make('notifications')
    await service.notify(budi, invoicePaid)
    transport.assertNothingSent()
    assert.equal((await service.unread(budi)).length, 1)

    const forced = defineNotification<User>({ type: 'forced', via: () => ['mail'], toMail: () => ({ subject: 's', text: 't' }) })
    await assert.rejects(service.notify(budi, forced), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E103' && /no email/.test(error.message))
  })

  it('rejects an unknown channel before sending anything', async () => {
    const transport = fakeMail()
    await using test = await createTestApp({
      plugins: [database(dbConfig('unknown')), mail({ transport, from: 'a@x.id' }), notifications()],
    })
    const service = test.app.container.make('notifications')
    const typo = defineNotification<User>({ type: 'typo', via: () => ['mail', 'broadcast'], toMail: () => ({ subject: 's', text: 't' }) })
    await assert.rejects(service.notify(ada, typo), (error: unknown) => isFactoriaError(error) && /broadcast/.test(error.message))
    transport.assertNothingSent()
  })

  it('extend() registers a custom channel (the broadcast extension point)', async () => {
    await using test = await createTestApp({
      plugins: [database(dbConfig('extend')), mail({ transport: fakeMail(), from: 'a@x.id' }), notifications()],
    })
    const service = test.app.container.make('notifications')
    const delivered: unknown[] = []
    service.extend('broadcast', { send: (user, notification) => { delivered.push([user.id, notification.payloadFor('broadcast', user as never)]); return Promise.resolve() } })
    assert.deepEqual(service.channels.toSorted(), ['broadcast', 'database', 'mail'])
    const live = defineNotification<User>({ type: 'live', via: () => ['broadcast'], toChannel: { broadcast: (user) => ({ hello: user.name }) } })
    await service.notify(ada, live)
    assert.deepEqual(delivered, [[1, { hello: 'Ada' }]])
  })

  it('queue: true delivers through @factoria-js/queue, and survives a worker that starts later', async () => {
    const transport = fakeMail()
    const queued = defineNotification<User>({
      type: 'invoice.queued',
      queue: true,
      via: () => ['mail', 'database'],
      toMail: (user) => ({ subject: `Queued for ${user.name}`, text: 't' }),
      toDatabase: (user) => ({ message: `queued ${user.name}` }),
    })
    await using test = await createTestApp({
      plugins: [
        database(dbConfig('queued')),
        mail({ transport, from: 'noreply@factoria.id' }),
        queue(),
        notifications({ notifications: [queued as never] }),
      ],
    })
    const service = test.app.container.make('notifications')
    await service.notify(ada, queued)

    // Nothing was delivered inline: the job sits in the queue.
    transport.assertNothingSent()
    assert.equal((await service.unread(ada)).length, 0)
    assert.equal(await test.app.container.make('queue').size(), 1)

    const controller = new AbortController()
    const worker = test.app.container.make('queue').work({ signal: controller.signal, pollMs: 5 })
    try {
      await waitFor(() => transport.sent.length === 1, 'the queued mail')
      await waitFor(async () => (await service.unread(ada)).length === 1, 'the queued inbox entry')
    } finally {
      controller.abort()
      await worker
    }
    transport.assertSent((message) => message.subject === 'Queued for Ada')
    assert.equal(await test.app.container.make('queue').size(), 0)
  })

  it('queue: true without the queue plugin is FCT_E103', async () => {
    await using test = await createTestApp({
      plugins: [database(dbConfig('noqueue')), mail({ transport: fakeMail(), from: 'a@x.id' }), notifications()],
    })
    const queued = defineNotification<User>({ type: 'q', queue: true, via: () => ['database'], toDatabase: () => ({}) })
    await assert.rejects(test.app.container.make('notifications').notify(ada, queued), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E103')
  })
})
