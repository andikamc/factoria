import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDatabaseManager, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { createTestApp } from '@factoria-js/testing'
import { bucketOf, createDatabaseFlagProvider, createFlagClient, flags, inRollout } from '../src/index.ts'
import type { FlagProvider, FlagRecord } from '../src/index.ts'

async function withDatabase(run: (manager: DatabaseManager, file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-flags-'))
  const file = join(dir, 'flags.sqlite')
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
  try {
    await run(manager, file)
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
}

const staticProvider = (...records: FlagRecord[]): FlagProvider => ({ find: async (key) => records.find((record) => record.key === key) })
const flag = (partial: Partial<FlagRecord> & { key: string }): FlagRecord => ({ enabled: true, rolloutPercent: 0, variants: {}, rules: [], ...partial })

test('the bucket is the first 4 bytes of SHA-256(flag:user) mod 100', () => {
  for (const [flagKey, user] of [['new-checkout', 'user-1'], ['new-checkout', 'user-2'], ['beta', '42']] as const) {
    const digest = createHash('sha256').update(`${flagKey}:${user}`).digest()
    const expected = (digest[0]! * 2 ** 24 + digest[1]! * 2 ** 16 + digest[2]! * 2 ** 8 + digest[3]!) % 100
    assert.equal(bucketOf(flagKey, user), expected)
  }
  // The bucket depends on the flag too: the same user lands elsewhere in another flag.
  const buckets = new Set(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => bucketOf(name, 'user-1')))
  assert.ok(buckets.size > 1)
})

test('a 10 % rollout is stable per user: same result over 1000 evaluations and in another process', async () => {
  const client = createFlagClient(staticProvider(flag({ key: 'new-checkout', rolloutPercent: 10 })))
  const users = Array.from({ length: 200 }, (_, index) => `user-${index}`)
  const first = new Map<string, boolean>()
  for (const user of users) first.set(user, await client.getBooleanValue('new-checkout', false, { targetingKey: user }))
  for (let round = 0; round < 5; round += 1) {
    for (const user of users) assert.equal(await client.getBooleanValue('new-checkout', false, { targetingKey: user }), first.get(user), user)
  }
  const one = users[0] as string
  for (let index = 0; index < 1000; index += 1) assert.equal(await client.getBooleanValue('new-checkout', false, { targetingKey: one }), first.get(one))

  // A fresh process (own module graph, own hash state) buckets the same users identically.
  const script = `
    import { bucketOf } from ${JSON.stringify(new URL('../src/bucket.ts', import.meta.url).href)}
    const users = ${JSON.stringify(users)}
    process.stdout.write(JSON.stringify(users.map((user) => bucketOf('new-checkout', user) < 10)))
  `
  const child = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout) as boolean[], users.map((user) => first.get(user)))
})

test('a 10 % rollout reaches about 10 % of 10 000 users (±1.5 %)', async () => {
  const client = createFlagClient(staticProvider(flag({ key: 'new-checkout', rolloutPercent: 10 })))
  let enabled = 0
  for (let index = 0; index < 10_000; index += 1) if (await client.getBooleanValue('new-checkout', false, { targetingKey: `user-${index}` })) enabled += 1
  const share = enabled / 10_000
  assert.ok(share >= 0.085 && share <= 0.115, `share was ${share}`)
  // The same users in a 0 % and a 100 % rollout.
  assert.equal(inRollout('x', 'u', 0), false)
  assert.equal(inRollout('x', 'u', 100), true)
})

const growing = (percent: number) => createFlagClient(staticProvider(flag({ key: 'grow', rolloutPercent: percent })))

test('growing a rollout only adds users: nobody who had the feature loses it', async () => {
  const small = growing(10)
  const large = growing(25)
  for (let index = 0; index < 2000; index += 1) {
    const context = { targetingKey: `u${index}` }
    if (await small.getBooleanValue('grow', false, context)) assert.equal(await large.getBooleanValue('grow', false, context), true)
  }
})

test('details carry value, variant, reason and errorCode', async () => {
  const client = createFlagClient(
    staticProvider(
      flag({ key: 'on', rolloutPercent: 100 }),
      flag({ key: 'off', enabled: false, rolloutPercent: 100 }),
      flag({ key: 'zero', rolloutPercent: 0 }),
      flag({ key: 'split', rolloutPercent: 50 }),
      flag({ key: 'theme', rolloutPercent: 100, variants: { on: 'dark', off: 'light' } }),
      flag({ key: 'limit', rolloutPercent: 100, variants: { on: 25, off: 5 } }),
      flag({ key: 'config', rolloutPercent: 100, variants: { on: { retries: 3 }, off: { retries: 0 } } }),
      flag({ key: 'broken', rolloutPercent: 100, variants: { on: 'not-a-boolean' } }),
    ),
  )
  assert.deepEqual(await client.getBooleanDetails('on', false), { flagKey: 'on', value: true, variant: 'on', reason: 'STATIC' })
  assert.deepEqual(await client.getBooleanDetails('off', true), { flagKey: 'off', value: true, reason: 'DISABLED' })
  assert.deepEqual(await client.getBooleanDetails('zero', true), { flagKey: 'zero', value: false, variant: 'off', reason: 'STATIC' })
  assert.deepEqual(await client.getBooleanDetails('missing', true), { flagKey: 'missing', value: true, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND', errorMessage: 'Flag "missing" does not exist.' })
  const noKey = await client.getBooleanDetails('split', true)
  assert.equal(noKey.reason, 'ERROR')
  assert.equal(noKey.errorCode, 'TARGETING_KEY_MISSING')
  assert.equal(noKey.value, true)
  const split = await client.getBooleanDetails('split', false, { targetingKey: 'someone' })
  assert.equal(split.reason, 'SPLIT')
  assert.ok(split.variant === 'on' || split.variant === 'off')
  assert.equal(await client.getStringValue('theme', 'plain'), 'dark')
  assert.equal(await client.getNumberValue('limit', 1), 25)
  assert.deepEqual(await client.getObjectValue('config', { retries: 1 }), { retries: 3 })
  const mismatch = await client.getBooleanDetails('broken', false)
  assert.equal(mismatch.errorCode, 'TYPE_MISMATCH')
  assert.equal(mismatch.value, false)
  assert.equal((await client.getNumberDetails('theme', 9)).errorCode, 'TYPE_MISMATCH')
  assert.equal((await client.getObjectDetails('limit', { a: 1 })).errorCode, 'TYPE_MISMATCH')
})

test('targeting rules win over the rollout and use the context attributes', async () => {
  const client = createFlagClient(
    staticProvider(
      flag({
        key: 'beta',
        rolloutPercent: 0,
        variants: { on: true, off: false, vip: true },
        rules: [
          { attribute: 'plan', operator: 'in', value: ['pro', 'team'], variant: 'on' },
          { attribute: 'email', operator: 'endsWith', value: '@factoria.id', variant: 'on' },
          { attribute: 'age', operator: 'gte', value: 18, variant: 'vip' },
          { attribute: 'country', operator: 'notEquals', value: 'XX', variant: 'off' },
        ],
      }),
    ),
    { country: 'ID' },
  )
  const details = await client.getBooleanDetails('beta', false, { targetingKey: 'u', plan: 'pro' })
  assert.deepEqual([details.value, details.variant, details.reason], [true, 'on', 'TARGETING_MATCH'])
  assert.equal((await client.getBooleanDetails('beta', false, { email: 'a@factoria.id', country: 'XX' })).variant, 'on')
  assert.equal((await client.getBooleanDetails('beta', false, { age: 21, country: 'XX' })).variant, 'vip')
  assert.equal((await client.getBooleanDetails('beta', true, { plan: 'free', country: 'XX' })).variant, 'off') // no rule matches → rollout 0 %
  assert.equal((await client.getBooleanDetails('beta', true, { plan: 'free' })).reason, 'TARGETING_MATCH') // defaultContext supplies country
})

test('a failing provider returns the default instead of throwing', async () => {
  const client = createFlagClient({ find: async () => Promise.reject(new Error('db down')) })
  const result = await client.getBooleanDetails('any', true)
  assert.deepEqual([result.value, result.reason, result.errorCode, result.errorMessage], [true, 'ERROR', 'GENERAL', 'db down'])
})

test('the database provider stores flags in factoria_feature_flags and reads changes immediately', async () => {
  await withDatabase(async (manager) => {
    const provider = createDatabaseFlagProvider({ database: () => manager })
    const client = createFlagClient(provider)
    assert.equal(await client.getBooleanValue('checkout', false, { targetingKey: 'u1' }), false)
    assert.equal((await client.getBooleanDetails('checkout', false)).errorCode, 'FLAG_NOT_FOUND')

    await provider.save({ key: 'checkout', enabled: true, rolloutPercent: 100 })
    assert.equal(await client.getBooleanValue('checkout', false, { targetingKey: 'u1' }), true)

    await provider.save({ key: 'checkout', rolloutPercent: 10, rules: [{ attribute: 'role', operator: 'equals', value: 'staff', variant: 'on' }] })
    assert.equal(await client.getBooleanValue('checkout', false, { targetingKey: 'u1', role: 'staff' }), true)
    const row = await manager.from('factoria_feature_flags').where('key', 'checkout').first()
    assert.deepEqual([row?.enabled === true || row?.enabled === 1, Number(row?.rollout_percent)], [true, 10])
    assert.deepEqual(JSON.parse(String(row?.rules)), [{ attribute: 'role', operator: 'equals', value: 'staff', variant: 'on' }])

    await provider.save({ key: 'checkout', enabled: false })
    assert.equal((await client.getBooleanDetails('checkout', true)).reason, 'DISABLED')
    await provider.save({ key: 'banner', enabled: true, rolloutPercent: 100, variants: { on: 'Sale!', off: '' } })
    assert.equal(await client.getStringValue('banner', ''), 'Sale!')

    await provider.delete('checkout')
    assert.equal((await client.getBooleanDetails('checkout', false)).errorCode, 'FLAG_NOT_FOUND')
  })
})

test('two connections to one database file agree on every user (rollouts are shared between processes)', async () => {
  await withDatabase(async (manager, file) => {
    const other = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
    try {
      await createDatabaseFlagProvider({ database: () => manager }).save({ key: 'shared', enabled: true, rolloutPercent: 10 })
      const a = createFlagClient(createDatabaseFlagProvider({ database: () => manager }))
      const b = createFlagClient(createDatabaseFlagProvider({ database: () => other }))
      for (let index = 0; index < 300; index += 1) {
        const context = { targetingKey: `user-${index}` }
        assert.equal(await a.getBooleanValue('shared', false, context), await b.getBooleanValue('shared', false, context))
      }
    } finally {
      await other.close()
    }
  })
})

test('the plugin binds a flag client over a custom provider', async () => {
  await using app = await createTestApp({ plugins: [flags({ provider: staticProvider(flag({ key: 'x', rolloutPercent: 100 })), defaultContext: { env: 'test' } })] })
  assert.equal(await app.app.container.make('flags').getBooleanValue('x', false), true)
})
