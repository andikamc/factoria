import { AsyncLocalStorage } from 'node:async_hooks'
import { currentContext, registerContextDisposable } from './context.ts'
import { FactoriaError } from './errors.ts'
import type {
  AnyToken,
  BindingInfo,
  BindingKey,
  Container,
  ContainerBindings,
  Factory,
  InjectionTokenLike,
  Lifetime,
  Token,
} from './contracts.ts'

/** A token for interfaces and values that have no class. */
export class InjectionToken<T> implements InjectionTokenLike<T> {
  readonly description: string
  /** Phantom; never set at runtime. */
  declare readonly __type?: T

  constructor(description: string) {
    this.description = description
  }

  toString(): string {
    return `InjectionToken(${this.description})`
  }
}

interface BindingRecord {
  readonly key: unknown
  readonly lifetime: Lifetime
  readonly factory: Factory<unknown> | undefined
  readonly value: unknown
  /** Bound by `singleton()` / `transient()` / `instance()` / `swap()`, not created on demand. */
  readonly explicit: boolean
  readonly owner: string | undefined
  readonly swapped: boolean
  /** The binding `restore()` brings back; `undefined` when the token had none. */
  readonly original: BindingRecord | undefined
  resolved: boolean
  instance: unknown
}

interface Frame {
  readonly key: unknown
  readonly label: string
  readonly lifetime: Lifetime
}

interface ContainerState {
  locked: boolean
  owner: string | undefined
  /** True while the current owner is a plugin; only plugins are held to the core-service guard. */
  ownerIsPlugin: boolean
  /** Core service keys a plugin may not rebind during its register/boot (FCT_E028). */
  readonly protected: Set<unknown>
}

/**
 * Internal handle used by the application to mark the register phase and to record
 * which plugin or provider owns new bindings.
 * @internal
 */
export interface ContainerControl {
  /** While locked, `make()` / `inject()` throw FCT_E004. */
  lockRegistration(): void
  unlockRegistration(): void
  /**
   * Owner recorded in `bindings()` for bindings created from now on. `kind` says whether the owner
   * is a plugin (held to the core-service guard) or a provider (the app's own code, exempt).
   */
  setOwner(owner: string | undefined, kind?: 'plugin' | 'provider'): void
  /**
   * Marks keys as core services: while a key is bound with no owner, a bind or `swap()` made while
   * a plugin owns registration throws FCT_E028. The app, its providers and `swap()` outside a plugin
   * can still replace them. This catches accidents, not hostile plugins: the owner is only set while
   * a plugin's register()/boot() (or another stage method) is running, so work it defers to a hook
   * or timer that fires later is not attributed to it and is not blocked.
   */
  protectKeys(keys: readonly unknown[]): void
}

const controls = new WeakMap<Container, ContainerControl>()
const containerScope = new AsyncLocalStorage<Container>()
/** Set for the duration of one synchronous construction, so field initializers can call `inject()`. */
let constructing: Container | undefined

/** Marks `container` as the one constructing; returns the previous marker to restore. */
function enterConstruction(container: Container | undefined): Container | undefined {
  const previous = constructing
  constructing = container
  return previous
}

/**
 * The internal control handle of a container created by `createContainer()`.
 * @internal
 */
export function containerControl(container: Container): ContainerControl {
  const control = controls.get(container)
  if (control === undefined) {
    throw new FactoriaError('FCT_E049', 'The container was not created by createContainer().')
  }
  return control
}

function tokenLabel(token: unknown): string {
  if (typeof token === 'string') return token
  if (typeof token === 'function') return token.name || 'AnonymousClass'
  if (typeof token === 'object' && token !== null && 'description' in token) return String(token.description)
  return String(token)
}

function disposer(value: unknown): (() => unknown) | undefined {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return undefined
  const target = value as { [Symbol.asyncDispose]?: unknown; [Symbol.dispose]?: unknown; dispose?: unknown }
  const method = target[Symbol.asyncDispose] ?? target.dispose ?? target[Symbol.dispose]
  return typeof method === 'function' ? () => method.call(value) : undefined
}

function constructorFactory(token: unknown): Factory<unknown> | undefined {
  if (typeof token !== 'function') return undefined
  return () => new (token as new () => unknown)()
}

class ContainerImpl implements Container {
  readonly #state: ContainerState
  readonly #bindings = new Map<unknown, BindingRecord>()
  readonly #stack: Frame[] = []
  /** Resolved singletons and transients with a dispose method, in creation order. */
  #created: unknown[] = []

  constructor(state: ContainerState) {
    this.#state = state
  }

  singleton<K extends BindingKey>(key: K, factory: Factory<ContainerBindings[K]>): this
  singleton<T>(token: Token<T>, factory?: Factory<T>): this
  singleton(token: unknown, factory?: Factory<unknown>): this {
    return this.#bind(token, 'singleton', factory, undefined)
  }

  transient<K extends BindingKey>(key: K, factory: Factory<ContainerBindings[K]>): this
  transient<T>(token: Token<T>, factory?: Factory<T>): this
  transient(token: unknown, factory?: Factory<unknown>): this {
    return this.#bind(token, 'transient', factory, undefined)
  }

  instance<K extends BindingKey>(key: K, value: ContainerBindings[K]): this
  instance<T>(token: Token<T>, value: T): this
  instance(token: unknown, value: unknown): this {
    return this.#bind(token, 'instance', undefined, value)
  }

  swap<K extends BindingKey>(key: K, factory: Factory<ContainerBindings[K]>): this
  swap<T>(token: Token<T>, factory: Factory<T>): this
  swap(token: unknown, factory: Factory<unknown>): this {
    this.#guardCoreService(token)
    const current = this.#bindings.get(token)
    this.#bindings.set(token, {
      key: token,
      lifetime: current === undefined || current.lifetime === 'instance' ? 'singleton' : current.lifetime,
      factory,
      value: undefined,
      explicit: current?.explicit ?? false,
      owner: current?.owner,
      swapped: true,
      // swapping twice must still restore the very first binding
      original: current?.swapped === true ? current.original : current,
      resolved: false,
      instance: undefined,
    })
    return this
  }

  restore(token?: AnyToken): this {
    const restoreOne = (key: unknown): void => {
      const record = this.#bindings.get(key)
      if (record === undefined || !record.swapped) return
      if (record.original === undefined) this.#bindings.delete(key)
      else this.#bindings.set(key, record.original)
    }
    if (token === undefined) {
      // restoreOne() may delete entries; iterate a snapshot of the keys
      for (const key of Array.from(this.#bindings.keys())) restoreOne(key)
    } else {
      restoreOne(token)
    }
    return this
  }

  make<K extends BindingKey>(key: K): ContainerBindings[K]
  make<T>(token: Token<T>): T
  make(token: unknown): unknown {
    return this.#resolve(token)
  }

  has(token: AnyToken): boolean {
    return this.#bindings.has(token)
  }

  run<R>(fn: () => R): R {
    return containerScope.run(this, fn)
  }

  validate(): void {
    // resolving may add implicit bindings to the map; iterate a snapshot
    for (const record of Array.from(this.#bindings.values())) {
      if (record.explicit && record.lifetime === 'singleton') this.#resolve(record.key)
    }
  }

  bindings(): readonly BindingInfo[] {
    return [...this.#bindings.values()].map((record) => ({
      token: tokenLabel(record.key),
      lifetime: record.lifetime,
      owner: record.owner,
      swapped: record.swapped,
    }))
  }

  async dispose(): Promise<void> {
    const pending = this.#created.splice(0).reverse()
    const errors: unknown[] = []
    for (const instance of pending) {
      try {
        await disposer(instance)?.()
      } catch (error) {
        errors.push(error)
      }
    }
    // A disposed singleton must not be handed out again.
    for (const root of this.#bindings.values()) {
      for (let record: BindingRecord | undefined = root; record !== undefined; record = record.original) {
        if (record.lifetime === 'singleton') {
          record.resolved = false
          record.instance = undefined
        }
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, `Failed to dispose ${errors.length} service(s)`)
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose()
  }

  /**
   * FCT_E028 when a plugin replaces a core service the app owns while it is registering or booting.
   * Providers are the app's own code and are exempt. An accident check, not an isolation boundary.
   */
  #guardCoreService(key: unknown): void {
    const owner = this.#state.owner
    if (owner === undefined || !this.#state.ownerIsPlugin || !this.#state.protected.has(key)) return
    // Still guarded after a provider replaced the service: the app owns it either way.
    if (!this.#bindings.has(key)) return
    const label = tokenLabel(key)
    throw new FactoriaError(
      'FCT_E028',
      `[${owner}] Cannot rebind core service ${label}; core services cannot be replaced by plugins. Bind your own token, or replace ${label} in the application itself or one of its providers.`,
      { meta: { plugin: owner, token: label } },
    )
  }

  #bind(key: unknown, lifetime: Lifetime, factory: Factory<unknown> | undefined, value: unknown): this {
    this.#guardCoreService(key)
    this.#bindings.set(key, {
      key,
      lifetime,
      factory: factory ?? constructorFactory(key),
      value,
      explicit: true,
      owner: this.#state.owner,
      swapped: false,
      original: undefined,
      resolved: lifetime === 'instance',
      instance: undefined,
    })
    return this
  }

  #resolve(token: unknown): unknown {
    const label = tokenLabel(token)
    if (this.#state.locked) {
      const prefix = this.#state.owner === undefined ? '' : `[${this.#state.owner}] `
      throw new FactoriaError(
        'FCT_E004',
        `${prefix}Cannot resolve ${label} while providers and plugins are registering; resolve it in boot() or later.`,
      )
    }
    let record = this.#bindings.get(token)
    if (record === undefined) record = this.#implicitBinding(token, label)
    if (record.lifetime === 'instance') return record.value
    if (record.lifetime === 'singleton' && record.resolved) return record.instance
    return this.#construct(record, label)
  }

  /** An unbound concrete class becomes a singleton on first use. */
  #implicitBinding(token: unknown, label: string): BindingRecord {
    const canConstruct = typeof token === 'function' && token.length === 0 && token.prototype !== undefined
    if (!canConstruct) {
      throw new FactoriaError(
        'FCT_E003',
        `No binding for ${label}, and it cannot be constructed. Register it with container.singleton(), container.transient() or container.instance().`,
      )
    }
    const record: BindingRecord = {
      key: token,
      lifetime: 'singleton',
      factory: constructorFactory(token),
      value: undefined,
      explicit: false,
      owner: undefined,
      swapped: false,
      original: undefined,
      resolved: false,
      instance: undefined,
    }
    this.#bindings.set(token, record)
    return record
  }

  #construct(record: BindingRecord, label: string): unknown {
    const cycleStart = this.#stack.findIndex((frame) => frame.key === record.key)
    if (cycleStart !== -1) {
      const path = [...this.#stack.slice(cycleStart).map((frame) => frame.label), label]
      throw new FactoriaError('FCT_E001', `Dependency cycle: ${path.join(' → ')}`, { meta: { path } })
    }
    const factory = record.factory
    if (factory === undefined) {
      throw new FactoriaError('FCT_E003', `No factory for ${label}. Register it with container.singleton() or container.transient() and a factory.`)
    }

    this.#stack.push({ key: record.key, label, lifetime: record.lifetime })
    const previous = enterConstruction(this)
    let instance: unknown
    try {
      instance = factory(this)
    } finally {
      enterConstruction(previous)
      this.#stack.pop()
    }

    const dispose = disposer(instance)
    if (record.lifetime === 'transient' && dispose !== undefined) {
      const holder = this.#stack.findLast((frame) => frame.lifetime === 'singleton')
      if (holder !== undefined) {
        throw new FactoriaError(
          'FCT_E002',
          `Captive dependency: singleton ${holder.label} holds transient ${label}, which has dispose(). Make ${label} a singleton or create it inside the method that uses it.`,
          { meta: { singleton: holder.label, transient: label } },
        )
      }
    }
    if (record.lifetime === 'singleton') {
      record.instance = instance
      record.resolved = true
    }
    if (dispose !== undefined) {
      // A transient made during a request is disposed with that request, not held until shutdown.
      const ctx = record.lifetime === 'transient' ? currentContext() : undefined
      if (ctx !== undefined) registerContextDisposable(ctx, dispose)
      else this.#created.push(instance)
    }
    return instance
  }
}

/** Creates an empty dependency-injection container. */
export function createContainer(): Container {
  const state: ContainerState = { locked: false, owner: undefined, ownerIsPlugin: false, protected: new Set() }
  const container = new ContainerImpl(state)
  controls.set(container, {
    lockRegistration: () => {
      state.locked = true
    },
    unlockRegistration: () => {
      state.locked = false
    },
    setOwner: (owner, kind = 'plugin') => {
      state.owner = owner
      state.ownerIsPlugin = owner !== undefined && kind === 'plugin'
    },
    protectKeys: (keys) => {
      for (const key of keys) state.protected.add(key)
    },
  })
  return container
}

/**
 * Resolves a service. Works in class field initializers while the container constructs a
 * service, and anywhere inside `container.run()` (also across `await`).
 */
export function inject<K extends BindingKey>(key: K): ContainerBindings[K]
export function inject<T>(token: Token<T>): T
export function inject(token: unknown): unknown {
  const container = constructing ?? containerScope.getStore()
  if (container === undefined) {
    throw new FactoriaError(
      'FCT_E005',
      `inject(${tokenLabel(token)}) was called outside a container context. Use it in a field of a class resolved by the container, or wrap the call in container.run().`,
    )
  }
  return container.make(token as Token)
}
