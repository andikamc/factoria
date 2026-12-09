import { splitList } from '@factoria-js/support/data'
import { FACTORIA_API_VERSION } from './contracts.ts'
import type {
  AppContext,
  AppEnvironment,
  AppInfo,
  AppRole,
  AppState,
  Application,
  CheckResult,
  ConfigRepository,
  CreateAppOptions,
  Emitter,
  Encrypter,
  Hasher,
  HookRegistry,
  Logger,
  LoadedPluginInfo,
  Plugin,
  PluginContext,
  PluginScope,
  Provider,
  ShutdownResult,
  SystemCheck,
  Unsubscribe,
} from './contracts.ts'
import { createConfigRepository, loadConfigDir as loadConfigFiles, mergeConfig, setCurrentConfig } from './config.ts'
import { containerControl, createContainer, InjectionToken } from './container.ts'
import { createEncrypter, createHasher } from './crypto.ts'
import { loadEnv, setCurrentEnv } from './env.ts'
import { isFactoriaError, pluginError, FactoriaError } from './errors.ts'
import { EventEmitter } from './events.ts'
import { createHookRegistry, withOwner } from './hooks.ts'
import { createLogger } from './logger.ts'
import { listExtensions, createExtensionRegistry } from './extensions.ts'
import { resolvePluginOrder, validatePluginConfig } from './plugins.ts'

export { defineConfig } from './config.ts'

/** Container tokens for the services bound by core. */
export const LoggerToken = new InjectionToken<Logger>('Logger')
export const ConfigToken = new InjectionToken<ConfigRepository>('Config')
export const HooksToken = new InjectionToken<HookRegistry>('Hooks')
export const EventsToken = new InjectionToken<Emitter>('Events')
export const EncrypterToken = new InjectionToken<Encrypter>('Encrypter')
export const HasherToken = new InjectionToken<Hasher>('Hasher')
/** The application's resolved root directory: the `rootDir` option, or the working directory when none is given. */
export const RootDirToken = new InjectionToken<string>('RootDir')

type Stage = 'register' | 'boot' | 'start' | 'ready' | 'shutdown'

/** A provider or plugin, reduced to what the lifecycle needs. */
interface Unit {
  readonly name: string
  readonly kind: 'plugin' | 'provider'
  readonly scope: PluginScope
  readonly requires: readonly string[]
  readonly order: number
  run(stage: Stage): void | Promise<void>
}

const DEFAULT_SHUTDOWN_TIMEOUT = 10_000

function parseFlag(raw: string | undefined): boolean | undefined {
  const value = raw?.trim().toLowerCase()
  if (value === 'true' || value === '1' || value === 'yes') return true
  if (value === 'false' || value === '0' || value === 'no') return false
  return undefined
}

function describeArgs(args: readonly unknown[]): string {
  return args.map((arg) => (typeof arg === 'string' ? arg : typeof arg === 'function' ? 'lazy' : Array.isArray(arg) ? `${arg.length} item(s)` : typeof arg)).join(', ')
}

/** Runs `work`, giving up after `ms`. A late rejection of `work` stays handled because the race subscribed to it. */
async function withTimeout(work: () => void | Promise<void>, ms: number): Promise<'done' | 'timeout'> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  try {
    return await Promise.race([Promise.resolve().then(work).then(() => 'done' as const), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Creates an application. Nothing runs until `register()` (or `run()`) is called.
 * Lifecycle: register → boot → start → ready → shutdown, each allowed once, in order (FCT_E026).
 */
export function createApp(options: CreateAppOptions = {}): Application {
  const processEnv = options.processEnv ?? process.env
  const rootDir = options.rootDir ?? process.cwd()
  const environment: AppEnvironment = options.environment ?? processEnv.APP_ENV ?? (processEnv.NODE_ENV === 'production' ? 'production' : 'local')
  const role: AppRole = options.role ?? 'web'
  // Debug exposes 500 error details, so it is on by default only on a developer machine.
  const debug = options.debug ?? parseFlag(processEnv.APP_DEBUG) ?? environment === 'local'
  const shutdownTimeout = options.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT

  const container = createContainer()
  const control = containerControl(container)
  const hooks = createHookRegistry()
  const events = new EventEmitter()
  const extensions = createExtensionRegistry()
  const logger = options.loggerInstance ?? createLogger({ ...options.logger, bindings: { app: options.name ?? 'factoria-app', ...options.logger?.bindings } })

  let state: AppState = 'created'
  let busy = false
  let configRepository: ConfigRepository = createConfigRepository(options.config ?? {})
  let envValues: Readonly<Record<string, unknown>> | undefined
  let units: Unit[] = []
  let shutdownPromise: Promise<ShutdownResult> | undefined
  let shutdownRequested = false
  /** The lifecycle transition currently running, so shutdown() can wait for it instead of racing it. */
  let inFlight: Promise<void> | undefined

  const info: AppInfo = {
    name: options.name ?? 'factoria-app',
    env: environment,
    debug,
    rootDir,
    apiVersion: FACTORIA_API_VERSION,
    role,
  }

  // ── core services ──────────────────────────────────────────────────────────

  const appKeySource = (): { readonly key: string | undefined; readonly previous: string | undefined } => {
    const read = (name: string): string | undefined => {
      const fromEnv = envValues?.[name]
      return typeof fromEnv === 'string' ? fromEnv : processEnv[name]
    }
    return { key: read('APP_KEY'), previous: read('APP_PREVIOUS_KEYS') }
  }

  /** Created on first use, so an app without APP_KEY still boots (`core.app_key` reports it). */
  let realEncrypter: Encrypter | undefined
  const encrypter = (): Encrypter => {
    if (realEncrypter === undefined) {
      const { key, previous } = appKeySource()
      realEncrypter = createEncrypter({ key, previousKeys: splitList(previous) })
    }
    return realEncrypter
  }
  const lazyEncrypter: Encrypter = {
    encrypt: (value, purpose) => encrypter().encrypt(value, purpose),
    decrypt: (payload, purpose) => encrypter().decrypt(payload, purpose),
    decryptBytes: (payload, purpose) => encrypter().decryptBytes(payload, purpose),
    // createEncrypter always provides blindIndexes; a missing APP_KEY throws FCT_E031 from encrypter() first.
    blindIndexes: (value, purpose) => {
      const { blindIndexes } = encrypter()
      if (blindIndexes === undefined) throw new FactoriaError('FCT_E031', 'The app encrypter has no blind indexes.')
      return blindIndexes(value, purpose)
    },
  }

  const bindCoreServices = (): void => {
    control.setOwner(undefined)
    // A plugin rebinding these during register/boot fails with FCT_E028 (an accident check, not an
    // isolation boundary); the app, its providers and swap() outside a plugin still can.
    control.protectKeys([LoggerToken, ConfigToken, HooksToken, EventsToken, EventEmitter, EncrypterToken, HasherToken, RootDirToken])
    container
      .instance(LoggerToken, logger)
      .instance(ConfigToken, configRepository)
      .instance(HooksToken, hooks)
      .instance(EventsToken, events)
      .instance(EventEmitter, events)
      .instance(EncrypterToken, lazyEncrypter)
      .instance(HasherToken, createHasher())
      .instance(RootDirToken, rootDir)
  }

  const coreChecks: readonly SystemCheck[] = [
    {
      id: 'core.app_key',
      title: 'APP_KEY is set and valid',
      deployOnly: true,
      run: (): CheckResult => {
        try {
          // Validates APP_KEY and every APP_PREVIOUS_KEYS entry; errors name the entry index, never the key.
          const { key, previous } = appKeySource()
          createEncrypter({ key, previousKeys: splitList(previous) })
          return { status: 'pass' }
        } catch (error) {
          return { status: 'fail', message: error instanceof Error ? error.message : String(error), hint: 'Generate one with `node -e "console.log(\'base64:\'+crypto.randomBytes(32).toString(\'base64\'))"`.' }
        }
      },
    },
    {
      id: 'core.debug_in_production',
      title: 'Debug mode is off outside local',
      deployOnly: true,
      run: (): CheckResult =>
        debug && environment !== 'local'
          ? { status: 'fail', message: `Debug mode is on while the environment is "${environment}"; it is only allowed in "local".`, hint: 'Set APP_DEBUG=false.' }
          : { status: 'pass' },
    },
    {
      id: 'core.plugin_types',
      title: 'Plugins ship type declarations',
      // Detecting missing declarations needs the installed packages on disk; `fct check` in the console package does that.
      run: (): CheckResult => ({ status: 'pass', message: 'Type declarations are verified by `fct check` in @factoria-js/console.' }),
    },
  ]

  // ── lifecycle ──────────────────────────────────────────────────────────────

  const transition = async (from: AppState, to: AppState, method: string, work: () => Promise<void>): Promise<void> => {
    if (busy || state !== from) {
      throw new FactoriaError(
        'FCT_E026',
        `Cannot call ${method}() while the application is ${busy ? 'busy' : `"${state}"`}; it must be "${from}" (register → boot → start → ready → shutdown).`,
        { meta: { state, expected: from } },
      )
    }
    busy = true
    const running = (async (): Promise<void> => {
      await work()
      // A shutdown requested meanwhile owns the state; finishing here must not bring the app back to life.
      if (shutdownRequested) {
        throw new FactoriaError('FCT_E026', `${method}() was interrupted because the application is shutting down.`, { meta: { state, expected: from } })
      }
      state = to
    })()
    inFlight = running
    try {
      await running
    } finally {
      busy = false
      if (inFlight === running) inFlight = undefined
    }
  }

  const runStage = async (stage: Exclude<Stage, 'shutdown'>): Promise<void> => {
    for (const unit of units) {
      if (shutdownRequested) return
      try {
        await unit.run(stage)
      } catch (error) {
        // Resolving too early or rebinding a core service already names the culprit and has its own code.
        if (isFactoriaError(error) && (error.code === 'FCT_E004' || error.code === 'FCT_E028')) throw error
        throw pluginError(unit.name, stage, error)
      } finally {
        // Bindings made after this unit (e.g. by the application) must not be credited to it.
        control.setOwner(undefined)
      }
    }
  }

  const buildUnits = async (): Promise<Unit[]> => {
    const providers: readonly Provider[] = options.providers ?? []
    const pluginList = typeof options.plugins === 'function' ? options.plugins(envValues ?? Object.freeze({})) : options.plugins ?? []
    const plugins = resolvePluginOrder(pluginList, { environment })

    const seen = new Set<string>()
    for (const provider of providers) {
      if (seen.has(provider.name) || plugins.some((entry) => entry.plugin.name === provider.name)) {
        throw new FactoriaError('FCT_E023', `[${provider.name}] Duplicate name; providers and plugins must have unique names.`)
      }
      seen.add(provider.name)
    }

    const configs = new Map<Plugin, unknown>()
    for (const { plugin } of plugins) configs.set(plugin, await validatePluginConfig(plugin))

    const owned = (name: string): HookRegistry => withOwner(hooks, name)
    const built: Unit[] = providers.map((provider, index) => {
      // Providers get the application itself, with `hooks` bound to their name.
      const context: AppContext = Object.create(app, { hooks: { value: owned(provider.name) } })
      return {
        name: provider.name,
        kind: 'provider',
        scope: 'global',
        requires: [],
        order: index,
        run: (stage) => {
          // Providers are the app's own code: they may replace core services (no FCT_E028).
          control.setOwner(provider.name, 'provider')
          return provider.definition[stage]?.(context)
        },
      }
    })
    for (const { plugin, scope } of plugins) {
      const context: PluginContext = {
        container,
        hooks: owned(plugin.name),
        extend: extensions.bind(plugin.name),
        config: configs.get(plugin),
        logger: logger.child({ plugin: plugin.name }),
        app: info,
      }
      built.push({
        name: plugin.name,
        kind: 'plugin',
        scope,
        requires: plugin.requires.plugins,
        order: built.length,
        run: (stage) => {
          control.setOwner(plugin.name, 'plugin')
          return plugin.definition[stage]?.(context)
        },
      })
    }
    return built
  }

  const doRegister = async (): Promise<void> => {
    if (options.env !== undefined) {
      envValues = loadEnv(options.env, { rootDir, appEnv: environment, processEnv })
      setCurrentEnv(envValues)
    }
    const fromFiles = (options.loadConfigDir ?? options.rootDir !== undefined) ? await loadConfigFiles(rootDir) : {}
    configRepository = createConfigRepository(mergeConfig(fromFiles, options.config ?? {}))
    setCurrentConfig(configRepository)

    bindCoreServices()
    extensions.add('check', 'core', coreChecks)

    const planned = await buildUnits()
    control.lockRegistration()
    try {
      units = []
      for (const unit of planned) {
        try {
          await unit.run('register')
        } catch (error) {
          if (isFactoriaError(error) && (error.code === 'FCT_E004' || error.code === 'FCT_E028')) throw error
          throw pluginError(unit.name, 'register', error)
        } finally {
          control.setOwner(undefined)
        }
        units.push(unit)
      }
    } finally {
      control.unlockRegistration()
      control.setOwner(undefined)
    }
  }

  const doBoot = async (): Promise<void> => {
    await hooks.emit('app:booting', app)
    await runStage('boot')
    container.validate()
    await hooks.emit('app:booted', app)
  }

  const doShutdown = async (reason: string): Promise<ShutdownResult> => {
    const timedOut: string[] = []
    const errors: { name: string; error: unknown }[] = []
    const cutOff = (name: string, what: string): void => {
      timedOut.push(name)
      logger.error({ code: 'FCT_E027', plugin: name }, `[${name}] ${what} did not finish within ${shutdownTimeout} ms and was cut off`)
    }
    try {
      const outcome = await withTimeout(async () => {
        await hooks.emit('app:terminating', app, reason)
      }, shutdownTimeout)
      if (outcome === 'timeout') cutOff('app:terminating', 'hook')
    } catch (error) {
      errors.push({ name: 'app:terminating', error })
    }
    for (const unit of [...units].reverse()) {
      try {
        const outcome = await withTimeout(() => unit.run('shutdown'), shutdownTimeout)
        if (outcome === 'timeout') cutOff(unit.name, 'shutdown')
      } catch (error) {
        errors.push({ name: unit.name, error: pluginError(unit.name, 'shutdown', error) })
      } finally {
        control.setOwner(undefined)
      }
    }
    try {
      const outcome = await withTimeout(() => container.dispose(), shutdownTimeout)
      if (outcome === 'timeout') cutOff('container', 'disposal')
    } catch (error) {
      errors.push({ name: 'container', error })
    }
    state = 'terminated'
    return { exitCode: timedOut.length > 0 || errors.length > 0 ? 1 : 0, timedOut, errors }
  }

  // ── the application object ─────────────────────────────────────────────────

  const app: Application = {
    name: info.name,
    env: info.env,
    debug: info.debug,
    rootDir: info.rootDir,
    apiVersion: info.apiVersion,
    role: info.role,
    container,
    hooks,
    logger,
    events,
    extensions,
    get config() {
      return configRepository
    },
    get state() {
      return state
    },
    get plugins(): readonly LoadedPluginInfo[] {
      const extensionEntries = listExtensions(extensions)
      const bindings = container.bindings()
      return units.map((unit) => ({
        name: unit.name,
        kind: unit.kind,
        order: unit.order,
        scope: unit.scope,
        requires: unit.requires,
        hooks: hooks.listeners().filter((listener) => listener.owner === unit.name),
        extensions: extensionEntries.filter((entry) => entry.owner === unit.name).map((entry) => ({ point: entry.point, detail: describeArgs(entry.args) })),
        bindings: bindings.filter((binding) => binding.owner === unit.name).map((binding) => binding.token),
      }))
    },

    register: () => transition('created', 'registered', 'register', doRegister),
    async boot() {
      let workFailed = false
      try {
        await transition('registered', 'booted', 'boot', async () => {
          try {
            await doBoot()
          } catch (error) {
            workFailed = true
            throw error
          }
        })
      } catch (error) {
        // Only a failure of the boot work itself releases resources; a wrong-order call must leave the app alone.
        if (workFailed) await app.shutdown('boot failed')
        throw error
      }
    },
    start: () =>
      transition('booted', 'started', 'start', async () => {
        await runStage('start')
      }),
    ready: () =>
      transition('started', 'ready', 'ready', async () => {
        await runStage('ready')
        if (!shutdownRequested) await hooks.emit('app:ready', app)
      }),
    async run() {
      if (state === 'created') await app.register()
      if (state === 'registered') await app.boot()
      if (state === 'booted') await app.start()
      if (state === 'started') await app.ready()
      if (state !== 'ready') {
        throw new FactoriaError('FCT_E026', `Cannot call run() while the application is "${state}".`, { meta: { state } })
      }
    },
    shutdown(reason = 'shutdown') {
      if (shutdownPromise === undefined) {
        shutdownRequested = true
        state = 'terminating'
        // Let an in-flight transition settle first, so it cannot overwrite the final state.
        const settled = inFlight?.catch(() => undefined) ?? Promise.resolve()
        shutdownPromise = settled.then(() => doShutdown(reason))
      }
      return shutdownPromise
    },
    handleSignals(signalOptions = {}) {
      const signals = signalOptions.signals ?? ['SIGTERM', 'SIGINT']
      const handlers = signals.map((signal): [NodeJS.Signals, () => void] => [
        signal,
        () => {
          void app.shutdown(signal).then((result) => {
            process.exitCode = result.exitCode
            if (signalOptions.exit === true) process.exit(result.exitCode)
          })
        },
      ])
      for (const [signal, handler] of handlers) process.once(signal, handler)
      const unsubscribe: Unsubscribe = () => {
        for (const [signal, handler] of handlers) process.off(signal, handler)
      }
      return unsubscribe
    },
  }
  return app
}
