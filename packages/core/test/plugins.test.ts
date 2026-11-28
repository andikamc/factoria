import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import './augment.ts'
import {
  InjectionToken,
  FACTORIA_API_VERSION,
  createApp,
  createContainer,
  definePlugin,
  defineProvider,
  resolvePluginOrder,
  satisfiesRange,
} from '../src/index.ts'
import type { StandardSchemaV1 } from '../src/index.ts'

/** Minimal Standard Schema for `{ table: string }` with a default, so no schema library is needed. */
function tableSchema(): StandardSchemaV1<{ table?: string } | undefined, { table: string }> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      async validate(value) {
        const input = (value ?? {}) as { table?: unknown }
        if (input.table !== undefined && typeof input.table !== 'string') {
          return { issues: [{ message: 'Expected string', path: ['table'] }] }
        }
        return { value: { table: input.table ?? 'audit_logs' } }
      },
    },
  }
}

class AuditLog {
  readonly records: string[] = []
  readonly table: string
  constructor(table = 'audit_logs') {
    this.table = table
  }
  record(action: string): void {
    this.records.push(action)
  }
}

/** The sample plugin from design §13, with the HTTP parts reduced to what core can run. */
function makeAudit() {
  const calls: string[] = []
  const audit = definePlugin({
    name: '@acme/audit',
    requires: { factoria: '^1.0', plugins: [] },
    config: tableSchema(),
    register({ container, config }) {
      calls.push('register')
      container.singleton(AuditLog, () => new AuditLog(config.table))
    },
    boot({ hooks, extend, container }) {
      calls.push('boot')
      const log = container.make(AuditLog)
      hooks.on('app:ready', () => log.record('app:ready'))
      extend.command({ name: 'audit:prune', description: 'Prune audit rows' })
      extend.context('audit', () => log)
    },
    async shutdown({ container }) {
      calls.push('shutdown')
      container.make(AuditLog).record('flushed')
    },
  })
  return { audit, calls }
}

const noop = (name: string, extra: Record<string, unknown> = {}) => definePlugin({ name, ...extra })

describe('definePlugin', () => {
  it('installs the sample plugin and fires its hook', async () => {
    const { audit, calls } = makeAudit()
    const app = createApp({ plugins: [audit({ table: 'audit_trail' })], processEnv: {} })
    await app.run()
    assert.deepEqual(calls, ['register', 'boot'])
    const log = app.container.make(AuditLog)
    assert.equal(log.table, 'audit_trail')
    assert.deepEqual(log.records, ['app:ready'])
    await app.shutdown()
    assert.deepEqual(calls, ['register', 'boot', 'shutdown'])
    assert.deepEqual(log.records, ['app:ready', 'flushed'])
  })

  it('applies schema defaults and exposes what the plugin added', async () => {
    const { audit } = makeAudit()
    const app = createApp({ plugins: [audit()], processEnv: {} })
    await app.run()
    assert.equal(app.container.make(AuditLog).table, 'audit_logs')
    const [info] = app.plugins
    assert.equal(info?.name, '@acme/audit')
    assert.equal(info?.kind, 'plugin')
    assert.deepEqual(info?.hooks, [{ hook: 'app:ready', kind: 'on', owner: '@acme/audit' }])
    assert.deepEqual(info?.extensions.map((e) => e.point).sort(), ['command', 'context'])
    assert.deepEqual(info?.bindings, ['AuditLog'])
    assert.equal(info?.scope, 'global')
  })

  it('an installed plugin factory that is not registered does nothing', async () => {
    const { audit, calls } = makeAudit()
    audit({ table: 'ignored' })
    const app = createApp({ processEnv: {} })
    await app.run()
    assert.deepEqual(calls, [])
    assert.deepEqual(app.plugins, [])
    assert.equal(app.container.bindings().some((b) => b.token === 'AuditLog'), false)
  })

  it('factories carry pluginName and validate nothing at call time', () => {
    const { audit } = makeAudit()
    assert.equal(audit.pluginName, '@acme/audit')
    assert.doesNotThrow(() => audit({ table: 5 as never }))
  })

  it('config failures are FCT_E024 prefixed with the name', async () => {
    const { audit } = makeAudit()
    const app = createApp({ plugins: [audit({ table: 5 as never })], processEnv: {} })
    await assert.rejects(app.register(), { code: 'FCT_E024', message: /^\[@acme\/audit\] .*table: Expected string/ })
  })

  it('defineProvider returns a provider and runs with the app context', async () => {
    const log: string[] = []
    const provider = defineProvider({
      name: 'billing',
      register(app) {
        app.container.instance(new InjectionToken<string>('x'), 'y')
        log.push('register')
      },
      boot: (app) => void log.push(`boot:${app.state}`),
    })
    assert.equal(provider.kind, 'provider')
    const app = createApp({ providers: [provider], processEnv: {} })
    await app.run()
    assert.deepEqual(log, ['register', 'boot:registered'])
    assert.equal(app.plugins[0]?.kind, 'provider')
  })
})

describe('load order and dependency checks', () => {
  const order = (entries: Parameters<typeof resolvePluginOrder>[0], environment = 'local') =>
    resolvePluginOrder(entries, { environment }).map((r) => r.plugin.name)

  it('orders dependencies first and is stable otherwise', () => {
    const a = noop('a', { requires: { plugins: ['c'] } })()
    const b = noop('b')()
    const c = noop('c')()
    const d = noop('d', { requires: { plugins: ['b'] } })()
    assert.deepEqual(order([a, b, c, d]), ['b', 'c', 'a', 'd'])
    assert.deepEqual(order([b, c]), ['b', 'c'])
  })

  it('missing plugin → FCT_E020 starting with [name]', () => {
    const plugin = noop('@acme/audit', { requires: { plugins: ['@factoria-js/database'] } })()
    assert.throws(() => order([plugin]), { code: 'FCT_E020', message: /^\[@acme\/audit\] .*@factoria-js\/database/ })
  })

  it('cycle → FCT_E021 with the path', () => {
    const a = noop('a', { requires: { plugins: ['b'] } })()
    const b = noop('b', { requires: { plugins: ['c'] } })()
    const c = noop('c', { requires: { plugins: ['a'] } })()
    assert.throws(() => order([a, b, c]), { code: 'FCT_E021', message: /^\[a\] Plugin dependency cycle: a → b → c → a$/ })
  })

  it('incompatible requires.factoria → FCT_E022', () => {
    const plugin = noop('@acme/old', { requires: { factoria: '^2.0' } })()
    assert.throws(() => order([plugin]), { code: 'FCT_E022', message: new RegExp(`^\\[@acme/old\\] .*\\^2\\.0.*${FACTORIA_API_VERSION}`) })
    const broken = noop('@acme/broken', { requires: { factoria: 'latest' } })()
    assert.throws(() => order([broken]), { code: 'FCT_E022', message: /^\[@acme\/broken\] .*invalid/ })
  })

  it('duplicate names → FCT_E023', () => {
    assert.throws(() => order([noop('same')(), noop('same')()]), { code: 'FCT_E023', message: /^\[same\] / })
  })

  it('failures surface from createApp().register() too', async () => {
    const app = createApp({ plugins: [noop('p', { requires: { plugins: ['missing'] } })()], processEnv: {} })
    await assert.rejects(app.register(), { code: 'FCT_E020', message: /^\[p\] / })
  })

  it('wraps lifecycle failures with the plugin name (FCT_E025)', async () => {
    const plugin = noop('@acme/bad', {
      boot() {
        throw new Error('no database')
      },
    })()
    const app = createApp({ plugins: [plugin], processEnv: {} })
    await app.register()
    await assert.rejects(app.boot(), { code: 'FCT_E025', message: '[@acme/bad] boot failed: no database' })
  })

  it('a plugin that resolves a service while registering gets FCT_E004', async () => {
    const plugin = noop('@acme/eager', {
      register({ container }: { container: ReturnType<typeof createContainer> }) {
        container.make(AuditLog)
      },
    })()
    const app = createApp({ plugins: [plugin], processEnv: {} })
    await assert.rejects(app.register(), { code: 'FCT_E004', message: /^\[@acme\/eager\] / })
  })

  it('satisfiesRange supports ^ ~ >= exact x-ranges * and AND', () => {
    const cases: [string, string, boolean][] = [
      ['1.0.0', '^1.0', true],
      ['1.4.2', '^1.0', true],
      ['2.0.0', '^1.0', false],
      ['0.2.5', '^0.2.3', true],
      ['0.3.0', '^0.2.3', false],
      ['1.2.9', '~1.2', true],
      ['1.3.0', '~1.2.3', false],
      ['1.0.0', '>=1.0.0', true],
      ['1.0.0', '>=1.0.1', false],
      ['1.0.0', '1.0.0', true],
      ['1.0.1', '1.0.0', false],
      ['1.5.0', '1.x', true],
      ['1.5.0', '1.5.x', true],
      ['2.5.0', '1.x', false],
      ['9.9.9', '*', true],
      ['1.5.0', '>=1.2.0 <2', undefined as never],
      ['1.5.0', '>=1.2.0 ^1.4', true],
      ['1.1.0', '>=1.2.0 ^1.0', false],
    ]
    for (const [version, range, expected] of cases) {
      if (expected === undefined) continue
      assert.equal(satisfiesRange(version, range), expected, `${version} vs ${range}`)
    }
    assert.equal(satisfiesRange('1.0.0', 'nonsense'), undefined)
  })

  // Expected values match node-semver's satisfies() (without includePrerelease).
  it('satisfiesRange follows node-semver for comparators, ||, hyphens and prereleases', () => {
    const cases: [string, string, boolean][] = [
      ['1.2.3', '>=1.0.0 <2.0.0', true],
      ['2.0.0', '>=1.0.0 <2.0.0', false],
      ['1.0.0', '>1.0.0', false],
      ['1.0.1', '>1.0.0', true],
      ['1.0.0', '<=1.0.0', true],
      ['1.0.1', '<=1.0.0', false],
      ['0.9.9', '<1.0.0', true],
      ['1.0.0', '=1.0.0', true],
      ['1.0.1', '=1.0.0', false],
      ['1.9.0', '<=1.x', true],
      ['2.0.0', '<=1.x', false],
      ['2.0.0', '>1.x', true],
      ['1.9.9', '>1.x', false],
      ['2.0.0', '^1.0.0 || ^2.0.0', true],
      ['3.0.0', '^1.0.0 || ^2.0.0', false],
      ['1.5.0', '<1.0.0 || >=1.5.0 <1.6.0', true],
      ['1.3.0', '1.2.3 - 1.4.0', true],
      ['1.5.0', '1.2.3 - 1.4.0', false],
      ['1.4.0', '1.2.3 - 1.4.0', true],
      ['2.3.9', '1.2 - 2.3', true],
      ['2.4.0', '1.2 - 2.3', false],
      ['1.2.0', '1.2.3 - 2', false],
      ['2.9.9', '1.2.3 - 2', true],
      ['2.0.0-beta.2', '>=2.0.0-beta.1', true],
      ['2.0.0-beta.1', '>=2.0.0-beta.1', true],
      ['2.0.0-alpha', '>=2.0.0-beta.1', false],
      ['2.0.0-beta.1', '^1.0.0', false],
      ['1.2.3-alpha', '>=1.2.2', false],
      ['1.2.3-beta', '^1.2.3-alpha', true],
      ['1.2.4-beta', '^1.2.3-alpha', false],
      ['1.0.0-alpha.10', '>1.0.0-alpha.9', true],
      ['1.0.0-alpha.1', '>1.0.0-alpha', true],
      ['1.0.0-alpha.beta', '>1.0.0-alpha.1', true],
      ['1.0.0-beta.11', '<1.0.0-rc.1', true],
      ['1.0.0-rc.1', '<1.0.0', false],
      ['1.0.0', '>1.0.0-rc.1', true],
      ['1.0.0-0', '<1.0.0 || >=1.0.0-0 <1.0.0-1', true],
      ['1.0.0+build.5', '1.0.0', true],
      ['1.0.0', '1.0.0+build.9', true],
      ['1.2.3', '~1.2.0 || 2.x', true],
      ['0.0.3', '^0.0.3', true],
      ['0.0.4', '^0.0.3', false],
      ['1.2.3', '>= 1.2.0 < 1.3', true],
      ['0.0.0', '<0.x', false],
      ['5.0.0', '', true],
    ]
    assert.ok(cases.length >= 30)
    for (const [version, range, expected] of cases) {
      assert.equal(satisfiesRange(version, range), expected, `${version} vs "${range}"`)
    }
    for (const [version, range] of [['1.0.0', '>=1.0.0 ||| 2'], ['1.0.0', '1.2.3 -'], ['1.0.0', '>=01.0.0'], ['1.0.0', '1.0.0-01'], ['not-a-version', '*']]) {
      assert.equal(satisfiesRange(version ?? '', range ?? ''), undefined, `${version} vs "${range}"`)
    }
  })

  it('satisfiesRange rejects a number after a wildcard part, as node-semver does', () => {
    for (const range of ['1.x.3', '*.2', 'x.1.x', '1.*.0', '^1.x.3']) {
      assert.equal(satisfiesRange('1.5.3', range), undefined, range)
    }
    // Trailing wildcards stay valid.
    assert.equal(satisfiesRange('1.5.3', '1.x.x'), true)
    assert.equal(satisfiesRange('1.5.3', 'x.x.*'), true)
  })

  it('satisfiesRange reads Ruby-style ~> as ~', () => {
    assert.equal(satisfiesRange('1.2.5', '~>1.2'), true)
    assert.equal(satisfiesRange('1.3.0', '~>1.2'), false)
    assert.equal(satisfiesRange('1.2.5', '~> 1.2.3'), true)
    assert.equal(satisfiesRange('1.2.2', '~> 1.2.3'), false)
  })
})

describe('scope and environments', () => {
  it('an env: [local] plugin is not loaded in production', async () => {
    const loaded: string[] = []
    const inspector = noop('inspector', { register: () => void loaded.push('inspector') })()
    const core = noop('core-plugin', { register: () => void loaded.push('core-plugin') })()
    const entries = [core, { plugin: inspector, env: ['local'] }]

    const production = createApp({ plugins: entries, environment: 'production', processEnv: {} })
    await production.register()
    assert.deepEqual(loaded, ['core-plugin'])
    assert.deepEqual(production.plugins.map((p) => p.name), ['core-plugin'])

    loaded.length = 0
    const local = createApp({ plugins: entries, environment: 'local', processEnv: {} })
    await local.register()
    assert.deepEqual(loaded, ['core-plugin', 'inspector'])
  })

  it('records the route scope and lets requires see env-filtered plugins as missing', async () => {
    const scoped = noop('scoped')()
    const app = createApp({ plugins: [{ plugin: scoped, scope: 'routes' }], processEnv: {} })
    await app.register()
    assert.equal(app.plugins[0]?.scope, 'routes')

    const dev = noop('dev-tool')()
    const needy = noop('needy', { requires: { plugins: ['dev-tool'] } })()
    assert.throws(
      () => resolvePluginOrder([{ plugin: dev, env: ['local'] }, needy], { environment: 'production' }),
      { code: 'FCT_E020', message: /^\[needy\]/ },
    )
  })
})
