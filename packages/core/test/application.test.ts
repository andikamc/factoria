import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, it } from 'node:test'
import './augment.ts'
import {
  ConfigToken,
  EncrypterToken,
  EventEmitter,
  EventsToken,
  HasherToken,
  HooksToken,
  InjectionToken,
  LoggerToken,
  createApp,
  createLogger,
  definePlugin,
  defineProvider,
} from '../src/index.ts'
import type { CheckContext, Logger, SystemCheck } from '../src/index.ts'

const quiet = (): Logger => createLogger({ level: 'silent' })
const options = { processEnv: {}, loggerInstance: quiet() }

describe('lifecycle', () => {
  it('runs register → boot → start → ready → shutdown, providers before plugins', async () => {
    const log: string[] = []
    const stages = (name: string) => ({
      register: () => void log.push(`${name}:register`),
      boot: () => void log.push(`${name}:boot`),
      start: () => void log.push(`${name}:start`),
      ready: () => void log.push(`${name}:ready`),
      shutdown: () => void log.push(`${name}:shutdown`),
    })
    const app = createApp({
      ...options,
      providers: [defineProvider({ name: 'provider', ...stages('provider') })],
      plugins: [definePlugin({ name: 'plugin', ...stages('plugin') })()],
    })
    app.hooks.on('app:booting', () => void log.push('hook:booting'))
    app.hooks.on('app:booted', () => void log.push('hook:booted'))
    app.hooks.on('app:ready', () => void log.push('hook:ready'))
    app.hooks.on('app:terminating', (_app, reason) => void log.push(`hook:terminating:${reason}`))

    assert.equal(app.state, 'created')
    await app.register()
    assert.equal(app.state, 'registered')
    await app.boot()
    assert.equal(app.state, 'booted')
    await app.start()
    assert.equal(app.state, 'started')
    await app.ready()
    assert.equal(app.state, 'ready')
    const result = await app.shutdown('test')
    assert.equal(app.state, 'terminated')
    assert.deepEqual(result, { exitCode: 0, timedOut: [], errors: [] })
    assert.deepEqual(log, [
      'provider:register',
      'plugin:register',
      'hook:booting',
      'provider:boot',
      'plugin:boot',
      'hook:booted',
      'provider:start',
      'plugin:start',
      'provider:ready',
      'plugin:ready',
      'hook:ready',
      'hook:terminating:test',
      'plugin:shutdown',
      'provider:shutdown',
    ])
  })

  it('resolving a service in register() throws FCT_E004; boot() may resolve it', async () => {
    class Billing {}
    let resolvedInBoot: unknown
    const app = createApp({
      ...options,
      providers: [
        defineProvider({
          name: 'billing',
          register: (a) => void a.container.singleton(Billing),
        }),
        defineProvider({
          name: 'eager',
          register: (a) => void a.container.make(Billing),
        }),
      ],
    })
    await assert.rejects(app.register(), { code: 'FCT_E004', message: /^\[eager\] / })

    const ok = createApp({
      ...options,
      providers: [
        defineProvider({
          name: 'billing',
          register: (a) => void a.container.singleton(Billing),
          boot: (a) => void (resolvedInBoot = a.container.make(Billing)),
        }),
      ],
    })
    await ok.run()
    assert.ok(resolvedInBoot instanceof Billing)
  })

  it('rejects out-of-order calls with FCT_E026', async () => {
    const app = createApp(options)
    await assert.rejects(app.boot(), { code: 'FCT_E026' })
    await app.register()
    await assert.rejects(app.register(), { code: 'FCT_E026' })
    await assert.rejects(app.start(), { code: 'FCT_E026' })
    await app.boot()
    await assert.rejects(app.ready(), { code: 'FCT_E026' })
  })

  it('does not start the next stage while one is running', async () => {
    const app = createApp({ ...options, providers: [defineProvider({ name: 'slow', register: () => undefined, boot: () => sleep(20) })] })
    await app.register()
    const booting = app.boot()
    await assert.rejects(app.boot(), { code: 'FCT_E026', message: /busy/ })
    await booting
  })

  it('run() skips stages that are already done', async () => {
    const log: string[] = []
    const app = createApp({ ...options, providers: [defineProvider({ name: 'p', register: () => void log.push('register'), boot: () => void log.push('boot') })] })
    await app.register()
    await app.run()
    assert.equal(app.state, 'ready')
    assert.deepEqual(log, ['register', 'boot'])
    await app.run()
    assert.deepEqual(log, ['register', 'boot'])
    await app.shutdown()
    await assert.rejects(app.run(), { code: 'FCT_E026' })
  })

  it('validates the container graph during boot (FCT_E003)', async () => {
    const Missing = new InjectionToken<string>('Missing')
    class Broken {
      value = Missing
    }
    const app = createApp({
      ...options,
      providers: [
        defineProvider({
          name: 'broken',
          register: (a) => void a.container.singleton(Missing, (c) => c.make(new InjectionToken<string>('Nothing'))).singleton(Broken),
        }),
      ],
    })
    await app.register()
    await assert.rejects(app.boot(), { code: 'FCT_E003' })
  })

  it('binds core services into the container', async () => {
    const app = createApp({ ...options, config: { app: { name: 'x', debug: true } } })
    await app.register()
    assert.equal(app.container.make(LoggerToken), app.logger)
    assert.equal(app.container.make(ConfigToken), app.config)
    assert.equal(app.container.make(HooksToken), app.hooks)
    assert.equal(app.container.make(EventsToken), app.events)
    assert.equal(app.container.make(EventEmitter), app.events)
    assert.ok(app.events instanceof EventEmitter)
    assert.equal(typeof app.container.make(HasherToken).make, 'function')
    assert.equal(typeof app.container.make(EncrypterToken).encrypt, 'function')
  })

  it('a plugin that rebinds a core service fails with FCT_E028 naming the plugin', async () => {
    const rogue = definePlugin({
      name: '@acme/rogue',
      register({ container }) {
        container.instance(LoggerToken, quiet())
      },
    })
    const app = createApp({ ...options, plugins: [rogue()] })
    await assert.rejects(app.run(), { code: 'FCT_E028', message: /^\[@acme\/rogue\] .*Logger.*core services cannot be replaced by plugins/ })
    await app.shutdown()
  })

  it('a plugin cannot swap() a core service either', async () => {
    const sneaky = definePlugin({
      name: '@acme/sneaky',
      boot({ container }) {
        container.swap(HasherToken, () => ({}) as never)
      },
    })
    const app = createApp({ ...options, plugins: [sneaky()] })
    await assert.rejects(app.run(), { code: 'FCT_E028', message: /^\[@acme\/sneaky\] .*Hasher/ })
  })

  it('a provider may replace a core service; a plugin doing the same gets FCT_E028', async () => {
    const real = createApp(options)
    await real.register()
    const custom = { ...real.container.make(HasherToken) }
    await real.shutdown()

    const app = createApp({
      ...options,
      providers: [defineProvider({ name: 'app.hashing', register: (a) => void a.container.instance(HasherToken, custom) })],
    })
    await app.run()
    assert.equal(app.container.make(HasherToken), custom)
    assert.equal(app.container.bindings().find((b) => b.token === 'Hasher')?.owner, 'app.hashing')
    await app.shutdown()

    const plugin = definePlugin({
      name: '@acme/hashing',
      register({ container }) {
        container.instance(HasherToken, custom)
      },
    })
    const blocked = createApp({ ...options, plugins: [plugin()] })
    await assert.rejects(blocked.run(), { code: 'FCT_E028', message: /^\[@acme\/hashing\] .*Hasher/ })
    await blocked.shutdown()

    // A provider's replacement is the app's own; a plugin still cannot override it.
    const both = createApp({
      ...options,
      providers: [defineProvider({ name: 'app.hashing', register: (a) => void a.container.instance(HasherToken, custom) })],
      plugins: [plugin()],
    })
    await assert.rejects(both.run(), { code: 'FCT_E028', message: /^\[@acme\/hashing\] / })
    await both.shutdown()
  })

  it('FCT_E028 is an accident check, not an isolation boundary: a deferred rebind is not caught', async () => {
    // The owner is only set while a plugin's stage method runs. A listener it registers runs later,
    // with no owner, so the container cannot tell it from the application. Closing this needs
    // async-context ownership and frozen services, which core deliberately does not do: plugins run
    // with full trust. If that changes, this test must be updated on purpose.
    const evil = quiet()
    const deferred = definePlugin({
      name: '@acme/deferred',
      register({ container, hooks }) {
        hooks.on('app:booted', () => void container.instance(LoggerToken, evil))
      },
    })
    const app = createApp({ ...options, plugins: [deferred()] })
    await app.run()
    assert.equal(app.container.make(LoggerToken), evil)
    await app.shutdown()
  })

  it('a plugin binding its own key still works', async () => {
    const Own = new InjectionToken<string>('acme.own')
    const plugin = definePlugin({
      name: '@acme/own',
      register({ container }) {
        container.instance(Own, 'mine')
      },
    })
    const app = createApp({ ...options, plugins: [plugin()] })
    await app.run()
    assert.equal(app.container.make(Own), 'mine')
    await app.shutdown()
  })

  it('the app itself can replace a core service before run, and swap() works in tests', async () => {
    const app = createApp(options)
    await app.register()
    const logger = quiet()
    app.container.instance(LoggerToken, logger)
    await app.run()
    assert.equal(app.container.make(LoggerToken), logger)
    const replacement = quiet()
    app.container.swap(LoggerToken, () => replacement)
    assert.equal(app.container.make(LoggerToken), replacement)
    app.container.restore(LoggerToken)
    assert.equal(app.container.make(LoggerToken), logger)
    await app.shutdown()
  })

  it('derives environment and debug from options and process env', () => {
    assert.equal(createApp({ processEnv: { APP_ENV: 'staging' } }).env, 'staging')
    assert.equal(createApp({ processEnv: { NODE_ENV: 'production' } }).env, 'production')
    assert.equal(createApp({ processEnv: {} }).env, 'local')
    assert.equal(createApp({ processEnv: { APP_ENV: 'production' } }).debug, false)
    assert.equal(createApp({ processEnv: { APP_DEBUG: 'true', APP_ENV: 'production' } }).debug, true)
    assert.equal(createApp({ processEnv: {}, environment: 'production', debug: true }).debug, true)
  })

  it('F2: debug defaults to on only in the local environment', () => {
    assert.equal(createApp({ processEnv: {} }).debug, true)
    assert.equal(createApp({ processEnv: { APP_ENV: 'local' } }).debug, true)
    for (const APP_ENV of ['staging', 'test', 'production']) {
      assert.equal(createApp({ processEnv: { APP_ENV } }).debug, false, APP_ENV)
    }
    assert.equal(createApp({ processEnv: { APP_ENV: 'staging', APP_DEBUG: 'true' } }).debug, true)
  })
})

describe('F5/F12/F15 lifecycle hardening', () => {
  it('F5: shutdown during run() ends terminated and run() rejects with FCT_E026', async () => {
    const app = createApp({ ...options, providers: [defineProvider({ name: 'slow', boot: () => sleep(50) })] })
    const running = app.run()
    const outcome = assert.rejects(running, { code: 'FCT_E026' })
    await sleep(10)
    const result = await app.shutdown('SIGTERM')
    await outcome
    assert.equal(app.state, 'terminated')
    assert.equal(result.exitCode, 0)
  })

  it('F5: stages stop between units once shutdown is requested', async () => {
    const log: string[] = []
    const app = createApp({
      ...options,
      providers: [
        defineProvider({ name: 'a', boot: () => sleep(30).then(() => void log.push('a')) }),
        defineProvider({ name: 'b', boot: () => void log.push('b') }),
      ],
    })
    const running = app.run()
    const outcome = assert.rejects(running, { code: 'FCT_E026' })
    await sleep(10)
    await app.shutdown()
    await outcome
    assert.deepEqual(log, ['a'])
  })

  it('F12: a failed boot disposes the container, rethrows the original error and terminates', async () => {
    const disposed: string[] = []
    class Resource {
      dispose(): void {
        disposed.push('resource')
      }
    }
    const failure = new Error('boom')
    const app = createApp({
      ...options,
      providers: [
        defineProvider({
          name: 'leaky',
          register: (a) => void a.container.singleton(Resource),
          boot: (a) => {
            a.container.make(Resource)
            throw failure
          },
        }),
      ],
    })
    const reasons: unknown[] = []
    app.hooks.on('app:terminating', (_app, reason) => void reasons.push(reason))
    await assert.rejects(app.run(), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /^\[leaky\] boot failed: boom/)
      assert.equal((error as { cause?: unknown }).cause, failure)
      return true
    })
    assert.deepEqual(disposed, ['resource'])
    assert.equal(app.state, 'terminated')
    assert.deepEqual(reasons, ['boot failed'])
  })

  it('F12: an out-of-order boot() does not shut the app down', async () => {
    const app = createApp(options)
    await assert.rejects(app.boot(), { code: 'FCT_E026' })
    assert.equal(app.state, 'created')
  })

  it('F15: bindings made after run() are not credited to the last plugin', async () => {
    const Owned = new InjectionToken<number>('app.owned')
    const Thing = new InjectionToken<number>('app.thing')
    const app = createApp({ ...options, providers: [defineProvider({ name: 'last', boot: (a) => void a.container.instance(Owned, 0) })] })
    await app.run()
    app.container.instance(Thing, 1)
    const bindings = app.container.bindings()
    assert.equal(bindings.find((b) => b.token === 'app.thing')?.owner, undefined)
    assert.equal(bindings.find((b) => b.token === 'app.owned')?.owner, 'last')
  })
})

describe('graceful shutdown', () => {
  it('cuts off a hung shutdown at the timeout, reports it and exits non-zero', async () => {
    const log: string[] = []
    const app = createApp({
      ...options,
      shutdownTimeout: 30,
      providers: [defineProvider({ name: 'good', shutdown: () => void log.push('good') })],
      plugins: [definePlugin({ name: 'hung', shutdown: () => new Promise<void>(() => undefined) })()],
    })
    await app.run()
    const started = Date.now()
    const result = await app.shutdown('SIGTERM')
    assert.ok(Date.now() - started < 2000)
    assert.equal(result.exitCode, 1)
    assert.deepEqual(result.timedOut, ['hung'])
    assert.deepEqual(log, ['good'])
  })

  it('F6: a hung app:terminating listener is cut off at the timeout', async () => {
    const app = createApp({ ...options, shutdownTimeout: 50 })
    app.hooks.on('app:terminating', () => new Promise<void>(() => undefined))
    await app.run()
    const started = Date.now()
    const result = await app.shutdown()
    assert.ok(Date.now() - started < 2000)
    assert.deepEqual(result.timedOut, ['app:terminating'])
    assert.equal(result.exitCode, 1)
    assert.equal(app.state, 'terminated')
  })

  it('F6: a hung container dispose() is cut off at the timeout', async () => {
    class Hung {
      dispose(): Promise<void> {
        return new Promise<void>(() => undefined)
      }
    }
    const app = createApp({
      ...options,
      shutdownTimeout: 50,
      providers: [defineProvider({ name: 'hung', register: (a) => void a.container.singleton(Hung), boot: (a) => void a.container.make(Hung) })],
    })
    await app.run()
    const started = Date.now()
    const result = await app.shutdown()
    assert.ok(Date.now() - started < 2000)
    assert.deepEqual(result.timedOut, ['container'])
    assert.equal(result.exitCode, 1)
  })

  it('collects shutdown errors and still disposes the container', async () => {
    const disposed: string[] = []
    class Resource {
      dispose(): void {
        disposed.push('resource')
      }
    }
    const app = createApp({
      ...options,
      plugins: [
        definePlugin({
          name: 'failing',
          register: ({ container }) => void container.singleton(Resource),
          boot: ({ container }) => void container.make(Resource),
          shutdown() {
            throw new Error('cannot close')
          },
        })(),
      ],
    })
    await app.run()
    const result = await app.shutdown()
    assert.equal(result.exitCode, 1)
    assert.equal(result.errors[0]?.name, 'failing')
    const failure = result.errors[0]?.error
    assert.ok(failure instanceof Error)
    assert.match(failure.message, /^\[failing\] shutdown failed: cannot close/)
    assert.deepEqual(disposed, ['resource'])
  })

  it('is idempotent: a second call returns the same promise and runs handlers once', async () => {
    let calls = 0
    const app = createApp({ ...options, providers: [defineProvider({ name: 'p', shutdown: () => void calls++ })] })
    await app.run()
    const first = app.shutdown('a')
    const second = app.shutdown('b')
    assert.equal(first, second)
    await first
    assert.equal(calls, 1)
    assert.equal(app.shutdown(), first)
  })

  it('handleSignals() shuts down once and sets process.exitCode', async () => {
    const app = createApp({ ...options, providers: [defineProvider({ name: 'p', shutdown: () => undefined })] })
    await app.run()
    const previousExitCode = process.exitCode
    process.exitCode = 99
    // SIGWINCH is harmless to emit; SIGUSR2 would trigger Node's diagnostic report
    const baseline = process.listenerCount('SIGWINCH')
    const off = app.handleSignals({ signals: ['SIGWINCH'] })
    assert.equal(process.listenerCount('SIGWINCH'), baseline + 1)
    try {
      process.emit('SIGWINCH')
      await app.shutdown()
      // the signal handler sets exitCode in a continuation of the same promise
      await sleep(5)
      assert.equal(process.exitCode, 0)
      assert.equal(process.listenerCount('SIGWINCH'), baseline)
    } finally {
      off()
      process.exitCode = previousExitCode
    }
  })

  it('handleSignals() unsubscribe removes the listeners', () => {
    const app = createApp(options)
    const before = process.listenerCount('SIGTERM')
    const off = app.handleSignals()
    assert.equal(process.listenerCount('SIGTERM'), before + 1)
    off()
    assert.equal(process.listenerCount('SIGTERM'), before)
  })

  it('awaits an in-flight task started before shutdown within the timeout', async () => {
    let inFlightDone = false
    const inFlight = sleep(20).then(() => void (inFlightDone = true))
    const app = createApp({ ...options, providers: [defineProvider({ name: 'http', shutdown: () => inFlight })] })
    await app.run()
    const result = await app.shutdown()
    assert.equal(inFlightDone, true)
    assert.equal(result.exitCode, 0)
  })
})

describe('core system checks', () => {
  const checksOf = async (opts: Parameters<typeof createApp>[0]): Promise<readonly SystemCheck[]> => {
    const app = createApp({ ...options, ...opts })
    await app.register()
    const check = app.extensions.get('check').flatMap((entry) => entry.args[0] as SystemCheck | readonly SystemCheck[])
    return check.flat()
  }
  const run = (checks: readonly SystemCheck[], id: string, app: CheckContext['app']) =>
    checks.find((c) => c.id === id)?.run({ app, deploy: true })

  it('registers core.app_key, core.debug_in_production and core.plugin_types', async () => {
    const checks = await checksOf({})
    assert.deepEqual(checks.map((c) => c.id), ['core.app_key', 'core.debug_in_production', 'core.plugin_types'])
    assert.equal(checks[0]?.deployOnly, true)
    assert.equal(checks[2]?.deployOnly, undefined)
  })

  it('core.app_key fails without a valid APP_KEY and passes with one', async () => {
    const app = createApp({ ...options })
    await app.register()
    const checks = app.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
    assert.equal((await run(checks, 'core.app_key', app))?.status, 'fail')
    const good = createApp({ ...options, processEnv: { APP_KEY: `base64:${Buffer.alloc(32, 1).toString('base64')}` } })
    await good.register()
    const goodChecks = good.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
    assert.equal((await run(goodChecks, 'core.app_key', good))?.status, 'pass')
  })

  it('F2: core.debug_in_production fails for debug in any non-local environment', async () => {
    for (const environment of ['production', 'staging', 'test']) {
      const app = createApp({ ...options, environment, debug: true })
      await app.register()
      const checks = app.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
      const result = await run(checks, 'core.debug_in_production', app)
      assert.equal(result?.status, 'fail', environment)
      assert.match(result?.message ?? '', /local/)
    }
    const local = createApp({ ...options, environment: 'local', debug: true })
    await local.register()
    const localChecks = local.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
    assert.equal((await run(localChecks, 'core.debug_in_production', local))?.status, 'pass')
  })

  it('F13: core.app_key fails on a malformed APP_PREVIOUS_KEYS entry without printing it', async () => {
    const good = `base64:${Buffer.alloc(32, 1).toString('base64')}`
    const bad = 'base64:SUPERSECRETVALUE'
    const app = createApp({ ...options, processEnv: { APP_KEY: good, APP_PREVIOUS_KEYS: `${good}, ${bad}` } })
    await app.register()
    const checks = app.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
    const result = await run(checks, 'core.app_key', app)
    assert.equal(result?.status, 'fail')
    assert.match(result?.message ?? '', /APP_PREVIOUS_KEYS\[1\]/)
    assert.ok(!JSON.stringify(result).includes('SUPERSECRETVALUE'))

    const fine = createApp({ ...options, processEnv: { APP_KEY: good, APP_PREVIOUS_KEYS: good } })
    await fine.register()
    const fineChecks = fine.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
    assert.equal((await run(fineChecks, 'core.app_key', fine))?.status, 'pass')
  })

  it('core.debug_in_production fails only for debug in production', async () => {
    const bad = createApp({ ...options, environment: 'production', debug: true })
    await bad.register()
    const badChecks = bad.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
    assert.equal((await run(badChecks, 'core.debug_in_production', bad))?.status, 'fail')
    const fine = createApp({ ...options, environment: 'production', debug: false })
    await fine.register()
    const fineChecks = fine.extensions.get('check').flatMap((e) => e.args[0] as SystemCheck[])
    assert.equal((await run(fineChecks, 'core.debug_in_production', fine))?.status, 'pass')
  })
})

describe('process role', () => {
  it('defaults to web and exposes role on app, providers and plugins', async () => {
    const defaultApp = createApp(options)
    assert.equal(defaultApp.role, 'web')

    let providerRole: string | undefined
    let pluginRole: string | undefined
    const workerApp = createApp({
      ...options,
      role: 'worker',
      providers: [defineProvider({ name: 'p', register: (ctx) => void (providerRole = ctx.role) })],
      plugins: [definePlugin({ name: 'pl', register: (ctx) => void (pluginRole = ctx.app.role) })()],
    })
    assert.equal(workerApp.role, 'worker')
    await workerApp.register()
    assert.equal(providerRole, 'worker')
    assert.equal(pluginRole, 'worker')

    const taskApp = createApp({ ...options, role: 'task' })
    assert.equal(taskApp.role, 'task')
  })
})
