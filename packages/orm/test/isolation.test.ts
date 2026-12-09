import { strict as assert } from 'node:assert'
import { after, it } from 'node:test'
import { createApp, createLogger } from '@factoria-js/core'
import { database, sqlite } from '../../database/src/index.ts'
import { Model, col, orm } from '../src/index.ts'

/** One Model class shared by both apps: only the running container decides which database and key it uses. */
class Secret extends Model.define('isolation_secrets', { id: col.increments(), label: col.encrypted({ deterministic: true }) }) {}

const KEY_1 = `base64:${Buffer.alloc(32, 1).toString('base64')}`
const KEY_2 = `base64:${Buffer.alloc(32, 2).toString('base64')}`

function appWith(name: string, key: string) {
  return createApp({
    name,
    environment: 'local',
    processEnv: { APP_KEY: key },
    loggerInstance: createLogger({ level: 'silent' }),
    plugins: [database({ default: 'main', connections: { main: sqlite({ file: ':memory:' }) } }), orm()],
  })
}

const app1 = appWith('one', KEY_1)
const app2 = appWith('two', KEY_2)

after(async () => {
  await app1.shutdown('test done')
  await app2.shutdown('test done')
})

it('two apps keep their own database and encrypter when used concurrently in container.run()', async () => {
  await app1.register()
  await app2.register()
  await app1.run()
  await app2.run()

  const work = (app: typeof app1, label: string) =>
    app.container.run(async () => {
      const db = app.container.make('db')
      await db.rawQuery('create table isolation_secrets (id integer primary key autoincrement, label text, label_bidx text)')
      const row = await Secret.create({ label })
      const stored = (await db.from('isolation_secrets').where('id', row.id).first())!
      const found = await Secret.query().where('label', label).get()
      return { id: row.id, stored: String(stored.label), found: found.map((model) => model.label) }
    })

  const [one, two] = await Promise.all([work(app1, 'alpha'), work(app2, 'beta')])

  // Each app finds only its own plaintext through the blind index, and decrypts it back.
  assert.deepEqual(one.found, ['alpha'])
  assert.deepEqual(two.found, ['beta'])
  // The stored value is ciphertext, never the plaintext.
  assert.ok(!one.stored.includes('alpha'))
  assert.ok(!two.stored.includes('beta'))
  // Each app's database holds only its own row.
  assert.equal((await app1.container.run(() => app1.container.make('db').from('isolation_secrets').get())).length, 1)
  assert.equal((await app2.container.run(() => app2.container.make('db').from('isolation_secrets').get())).length, 1)
})
