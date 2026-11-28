import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import type { Logger } from '@factoria-js/core'
import { createConnectionRegistry, sqlite } from '../src/index.ts'
import type { ConnectionRegistryOptions, ConnectionSpec } from '../src/index.ts'

const PASSWORD = 'pa55-W0rd-never-logged'

/** Records every log call as text, to prove the password never appears. */
function capturingLogger(lines: string[]): Logger {
  const record = (level: string) => (...args: unknown[]) => {
    lines.push(`${level} ${JSON.stringify(args)}`)
  }
  const logger: Logger = {
    level: 'trace',
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    isLevelEnabled: () => true,
    child: () => logger,
  }
  return logger
}

/** A registry on in-memory SQLite, with a stub DNS table. */
function registry(options: ConnectionRegistryOptions & { readonly dns?: Readonly<Record<string, readonly string[]>> } = {}) {
  const lookups: string[] = []
  const built: ConnectionSpec[] = []
  const instance = createConnectionRegistry({
    connect: (spec) => {
      built.push(spec)
      return sqlite({ file: ':memory:' })
    },
    resolve: async (host) => {
      lookups.push(host)
      const addresses = options.dns?.[host]
      if (addresses === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' })
      return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
    },
    ...options,
  })
  return { instance, lookups, built }
}

const spec = (host: string, extra: Partial<ConnectionSpec> = {}): ConnectionSpec => ({ host, user: 'app', password: PASSWORD, database: 'client', ...extra })

describe('connection registry: allow-list', () => {
  it('the default (empty) allow-list refuses everything with FCT_E123', async () => {
    const { instance } = registry()
    for (const host of ['db.example.com', '8.8.8.8', '10.0.0.5', 'localhost', '::1']) {
      assert.throws(() => instance.get(spec(host)), (error: { code?: string; status?: number }) => error.code === 'FCT_E123' && error.status === 403, host)
    }
    assert.equal(instance.size, 0)
    await instance.closeAll()
  })

  it('an exact hostname that resolves to public addresses is allowed', async () => {
    const { instance, lookups } = registry({ allowedHosts: ['db.example.com'], dns: { 'db.example.com': ['93.184.216.34', '2606:2800:220:1::1'] } })
    const db = instance.get(spec('DB.Example.com.'))
    assert.equal((await db.rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1)
    assert.deepEqual(lookups, ['db.example.com'])
    assert.throws(() => instance.get(spec('other.example.com')), { code: 'FCT_E123' })
    await instance.closeAll()
  })

  it('IPv4 and IPv6 CIDRs allow addresses inside them, and nothing else', async () => {
    const { instance } = registry({ allowedHosts: ['10.20.0.0/16', 'fd00:abcd::/32', '203.0.113.7'] })
    for (const host of ['10.20.3.4', 'fd00:abcd:1::5', '[fd00:abcd::1]', '203.0.113.7']) {
      assert.equal((await instance.get(spec(host)).rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1, host)
    }
    for (const host of ['10.21.0.1', 'fd00:abce::1', '203.0.113.8', '127.0.0.1', '169.254.169.254']) {
      assert.throws(() => instance.get(spec(host)), { code: 'FCT_E123' }, host)
    }
    await instance.closeAll()
  })

  it('a hostname not on the list is allowed only when all its addresses are in a listed CIDR', async () => {
    const { instance } = registry({ allowedHosts: ['10.20.0.0/16'], dns: { 'inside.corp': ['10.20.1.1'], 'mixed.corp': ['10.20.1.1', '10.30.0.1'] } })
    assert.equal((await instance.get(spec('inside.corp')).rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1)
    await assert.rejects(instance.get(spec('mixed.corp')).rawQuery('select 1'), { code: 'FCT_E123' })
    await instance.closeAll()
  })

  it('rejects malformed allow-list entries', () => {
    for (const entry of ['10.0.0.0/33', 'not a host', 'db.example.com/24', '']) {
      assert.throws(() => createConnectionRegistry({ allowedHosts: [entry] }), { code: 'FCT_E070' }, entry)
    }
  })
})

describe('connection registry: DNS to private addresses', () => {
  const internal: Record<string, readonly string[]> = {
    'loopback.evil.test': ['127.0.0.1'],
    'metadata.evil.test': ['169.254.169.254'],
    'private.evil.test': ['93.184.216.34', '192.168.1.10'],
    'ula.evil.test': ['fd12:3456::1'],
    'linklocal6.evil.test': ['fe80::1'],
    'mapped.evil.test': ['::ffff:127.0.0.1'],
    'cgnat.evil.test': ['100.64.0.1'],
  }

  it('refuses a listed hostname when ANY resolved address is loopback, link-local, private or unique-local', async () => {
    const { instance, built } = registry({ allowedHosts: Object.keys(internal), dns: internal })
    for (const host of Object.keys(internal)) {
      await assert.rejects(instance.get(spec(host)).rawQuery('select 1'), (error: { code?: string; message?: string }) => error.code === 'FCT_E123' && !error.message!.includes(PASSWORD), host)
    }
    assert.equal(built.length, Object.keys(internal).length, 'connection configs built, but never connected')
    assert.equal(instance.size, 0, 'refused hosts keep no pool slot')
    await instance.closeAll()
  })

  it('allows a private address when its network is explicitly listed', async () => {
    const { instance } = registry({ allowedHosts: ['client.internal', '192.168.0.0/16'], dns: { 'client.internal': ['192.168.1.10'] } })
    assert.equal((await instance.get(spec('client.internal')).rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1)
    await instance.closeAll()
  })

  it('reports an unresolvable host as FCT_E070', async () => {
    const { instance } = registry({ allowedHosts: ['gone.example.com'] })
    await assert.rejects(instance.get(spec('gone.example.com')).rawQuery('select 1'), { code: 'FCT_E070' })
    await instance.closeAll()
  })
})

describe('connection registry: pools', () => {
  it('reuses one pool per spec; a different password or database is a different pool', async () => {
    const { instance, built } = registry({ allowedHosts: ['10.0.0.0/8'] })
    const a = instance.get(spec('10.0.0.1'))
    assert.equal(instance.get(spec('10.0.0.1')), a)
    assert.notEqual(instance.get(spec('10.0.0.1', { password: 'other' })), a)
    assert.notEqual(instance.get(spec('10.0.0.1', { database: 'other' })), a)
    assert.equal(instance.size, 3)
    assert.equal(built.length, 3)
    await instance.closeAll()
    assert.equal(instance.size, 0)
  })

  it('evicts the least recently used pool above maxConnections', async () => {
    const { instance } = registry({ allowedHosts: ['10.0.0.0/8'], maxConnections: 2 })
    const one = instance.get(spec('10.0.0.1'))
    await one.rawQuery('create table t (x integer)')
    const two = instance.get(spec('10.0.0.2'))
    await two.rawQuery('select 1')
    instance.get(spec('10.0.0.1')) // touch: 10.0.0.2 is now the least recently used
    instance.get(spec('10.0.0.3'))
    assert.equal(instance.size, 2)
    // The evicted pool refuses further use; the touched one kept its data.
    await assert.rejects(two.rawQuery('select 1'), { code: 'FCT_E070' })
    assert.deepEqual((await one.rawQuery('select count(*) as n from t')).rows[0], Object.assign(Object.create(null), { n: 0 }))
    // get() again opens a fresh pool for the evicted spec.
    assert.equal((await instance.get(spec('10.0.0.2')).rawQuery<{ one: number }>('select 1 as one')).rows[0]!.one, 1)
    await instance.closeAll()
  })

  it('an evicted pool finishes its running stream before closing', async () => {
    const { instance } = registry({ allowedHosts: ['10.0.0.0/8'], maxConnections: 1 })
    const db = instance.get(spec('10.0.0.1'))
    await db.rawQuery('create table n (i integer)')
    await db.rawQuery('insert into n with recursive c(i) as (select 1 union all select i + 1 from c where i < 50) select i from c')
    let seen = 0
    for await (const row of db.stream('select i from n')) {
      void row
      if (++seen === 1) instance.get(spec('10.0.0.2')) // evicts db mid-stream
    }
    assert.equal(seen, 50)
    await instance.closeAll()
  })

  it('closes pools idle longer than idleMs, with an unref’d timer', async () => {
    const { instance } = registry({ allowedHosts: ['10.0.0.0/8'], idleMs: 40 })
    const db = instance.get(spec('10.0.0.1'))
    await db.rawQuery('select 1')
    assert.equal(instance.size, 1)
    const deadline = Date.now() + 2000
    while (instance.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(instance.size, 0)
    await assert.rejects(db.rawQuery('select 1'), { code: 'FCT_E070' })
    await instance.closeAll()
  })

  it('close(spec) closes one pool', async () => {
    const { instance } = registry({ allowedHosts: ['10.0.0.0/8'] })
    instance.get(spec('10.0.0.1'))
    instance.get(spec('10.0.0.2'))
    await instance.close(spec('10.0.0.1'))
    assert.equal(instance.size, 1)
    await instance.closeAll()
  })

  it('validates the spec', () => {
    const { instance } = registry({ allowedHosts: ['10.0.0.0/8'] })
    assert.throws(() => instance.get({ host: '' }), { code: 'FCT_E070' })
    assert.throws(() => instance.get({ host: '10.0.0.1', port: 70_000 }), { code: 'FCT_E070' })
    assert.throws(() => instance.get({ host: '10.0.0.1', engine: 'oracle' as never }), { code: 'FCT_E070' })
  })
})

describe('connection registry: the password stays secret', () => {
  it('never appears in logs or error messages', async () => {
    const lines: string[] = []
    const { instance } = registry({
      allowedHosts: ['10.0.0.0/8', 'private.evil.test'],
      maxConnections: 1,
      idleMs: 30,
      dns: { 'private.evil.test': ['192.168.1.1'] },
      logger: capturingLogger(lines),
    })
    const messages: string[] = []
    const capture = (error: unknown) => {
      messages.push(String((error as Error).message), JSON.stringify((error as { meta?: unknown }).meta ?? {}))
    }
    await instance.get(spec('10.0.0.1')).rawQuery('select 1')
    await instance.get(spec('10.0.0.2')).rawQuery('select 1') // evicts the first pool: logged
    await instance.get(spec('private.evil.test')).rawQuery('select 1').catch(capture)
    try {
      instance.get(spec('8.8.8.8'))
    } catch (error) {
      capture(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 120)) // idle close: logged
    await instance.closeAll()
    assert.ok(lines.length >= 2, 'pool lifecycle was logged')
    assert.ok(messages.length >= 4)
    for (const text of [...lines, ...messages]) assert.ok(!text.includes(PASSWORD), `password leaked: ${text}`)
  })

  it('the built-in MySQL connection scrubs the password from its connect error', async () => {
    const instance = createConnectionRegistry({ allowedHosts: ['127.0.0.1'] })
    try {
      await assert.rejects(instance.get({ host: '127.0.0.1', port: 1, user: 'app', password: PASSWORD }).rawQuery('select 1'), (error: Error) => {
        assert.equal((error as { code?: string }).code, 'FCT_E070')
        assert.ok(!error.message.includes(PASSWORD))
        return true
      })
    } finally {
      await instance.closeAll()
    }
  })
})
