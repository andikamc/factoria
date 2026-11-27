import type {
  HookArgs,
  HookEmitter,
  HookFilter,
  HookInterceptor,
  HookKind,
  HookListener,
  HookListenerInfo,
  HookName,
  HookRegistry,
  HookResult,
  HookValue,
  Unsubscribe,
} from './contracts.ts'
import { FactoriaError } from './errors.ts'

type AnyFn = (...args: unknown[]) => unknown

interface Entry {
  readonly name: string
  readonly kind: HookKind
  readonly owner: string | undefined
  readonly fn: AnyFn
}

async function runOn(entries: readonly Entry[], args: unknown[]): Promise<void> {
  for (const entry of entries) await entry.fn(...args)
}

async function runFilters(entries: readonly Entry[], args: unknown[]): Promise<unknown> {
  let [value, ...rest] = args
  for (const entry of entries) value = await entry.fn(value, ...rest)
  return value
}

async function runInterceptors(entries: readonly Entry[], args: unknown[]): Promise<unknown> {
  for (const entry of entries) {
    const result = await entry.fn(...args)
    if (result !== undefined) return result
  }
  return undefined
}

class HookRegistryImpl implements HookRegistry {
  readonly #entries: Entry[] = []

  /** @internal */
  attach(kind: HookKind, name: string, fn: unknown, owner: string | undefined): Unsubscribe {
    const entry: Entry = { name, kind, owner, fn: fn as AnyFn }
    this.#entries.push(entry)
    return () => {
      const index = this.#entries.indexOf(entry)
      if (index !== -1) this.#entries.splice(index, 1)
    }
  }

  on<K extends HookName>(name: K, listener: HookListener<K>): Unsubscribe {
    return this.attach('on', name, listener, undefined)
  }

  filter<K extends HookName>(name: K, listener: HookFilter<K>): Unsubscribe {
    return this.attach('filter', name, listener, undefined)
  }

  intercept<K extends HookName>(name: K, listener: HookInterceptor<K>): Unsubscribe {
    return this.attach('intercept', name, listener, undefined)
  }

  listeners(name?: HookName): readonly HookListenerInfo[] {
    return this.#entries
      .filter((entry) => name === undefined || entry.name === name)
      .map((entry) => ({ hook: entry.name, kind: entry.kind, owner: entry.owner }))
  }

  emit<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<void> {
    return runOn(this.#select(name, 'on'), args as unknown[])
  }

  applyFilters<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<HookValue<K>> {
    return runFilters(this.#select(name, 'filter'), args as unknown[]) as Promise<HookValue<K>>
  }

  runInterceptors<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<HookResult<K> | undefined> {
    return runInterceptors(this.#select(name, 'intercept'), args as unknown[]) as Promise<HookResult<K> | undefined>
  }

  scoped(allow: (owner: string | undefined) => boolean): HookEmitter {
    return {
      emit: (name, ...args) => runOn(this.#select(name, 'on', allow), args as unknown[]),
      applyFilters: (name, ...args) =>
        runFilters(this.#select(name, 'filter', allow), args as unknown[]) as Promise<HookValue<typeof name>>,
      runInterceptors: (name, ...args) =>
        runInterceptors(this.#select(name, 'intercept', allow), args as unknown[]) as Promise<HookResult<typeof name> | undefined>,
    }
  }

  /** Snapshot, so listeners added or removed while hooks run do not change this run. */
  #select(name: string, kind: HookKind, allow?: (owner: string | undefined) => boolean): Entry[] {
    return this.#entries.filter((entry) => entry.name === name && entry.kind === kind && (allow === undefined || allow(entry.owner)))
  }
}

/** Creates a hook registry. Listeners run sequentially, in registration order, and are awaited. */
export function createHookRegistry(): HookRegistry {
  return new HookRegistryImpl()
}

/**
 * A view of `registry` whose new listeners record `owner` (a plugin or provider name).
 * @internal
 */
export function withOwner(registry: HookRegistry, owner: string): HookRegistry {
  if (!(registry instanceof HookRegistryImpl)) {
    throw new FactoriaError('FCT_E049', 'withOwner() needs a registry created by createHookRegistry().')
  }
  return {
    on: (name, listener) => registry.attach('on', name, listener, owner),
    filter: (name, listener) => registry.attach('filter', name, listener, owner),
    intercept: (name, listener) => registry.attach('intercept', name, listener, owner),
    listeners: (name) => registry.listeners(name),
    scoped: (allow) => registry.scoped(allow),
    emit: (name, ...args) => registry.emit(name, ...args),
    applyFilters: (name, ...args) => registry.applyFilters(name, ...args),
    runInterceptors: (name, ...args) => registry.runInterceptors(name, ...args),
  }
}
