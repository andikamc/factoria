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
  /** Every listener in registration order, for `listeners()`. */
  readonly #entries: Entry[] = []
  /**
   * Listeners per kind and hook name, in registration order. A bucket is replaced, never mutated, so a
   * run that already holds one keeps its snapshot when listeners are added or removed mid-run.
   */
  readonly #buckets: Record<HookKind, Map<string, readonly Entry[]>> = { on: new Map(), filter: new Map(), intercept: new Map() }

  /** @internal */
  attach(kind: HookKind, name: string, fn: unknown, owner: string | undefined): Unsubscribe {
    const entry: Entry = { name, kind, owner, fn: fn as AnyFn }
    this.#entries.push(entry)
    const buckets = this.#buckets[kind]
    buckets.set(name, [...(buckets.get(name) ?? []), entry])
    let attached = true
    return () => {
      if (!attached) return
      attached = false
      const index = this.#entries.indexOf(entry)
      if (index !== -1) this.#entries.splice(index, 1)
      const rest = (buckets.get(name) ?? []).filter((other) => other !== entry)
      if (rest.length === 0) buckets.delete(name)
      else buckets.set(name, rest)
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

  // With no listeners these return a resolved promise directly, without starting the async runner.
  emit<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<void> {
    const entries = this.#select(name, 'on')
    return entries === undefined ? Promise.resolve() : runOn(entries, args as unknown[])
  }

  applyFilters<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<HookValue<K>> {
    const entries = this.#select(name, 'filter')
    return entries === undefined
      ? Promise.resolve((args as unknown[])[0] as HookValue<K>)
      : (runFilters(entries, args as unknown[]) as Promise<HookValue<K>>)
  }

  runInterceptors<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<HookResult<K> | undefined> {
    const entries = this.#select(name, 'intercept')
    return entries === undefined
      ? Promise.resolve(undefined)
      : (runInterceptors(entries, args as unknown[]) as Promise<HookResult<K> | undefined>)
  }

  scoped(allow: (owner: string | undefined) => boolean): HookEmitter {
    return {
      emit: (name, ...args) => {
        const entries = this.#select(name, 'on', allow)
        return entries === undefined ? Promise.resolve() : runOn(entries, args as unknown[])
      },
      applyFilters: (name, ...args) => {
        const entries = this.#select(name, 'filter', allow)
        return entries === undefined
          ? Promise.resolve((args as unknown[])[0] as HookValue<typeof name>)
          : (runFilters(entries, args as unknown[]) as Promise<HookValue<typeof name>>)
      },
      runInterceptors: (name, ...args) => {
        const entries = this.#select(name, 'intercept', allow)
        return entries === undefined
          ? Promise.resolve(undefined)
          : (runInterceptors(entries, args as unknown[]) as Promise<HookResult<typeof name> | undefined>)
      },
    }
  }

  /**
   * The listeners for `name` of `kind`, in registration order, narrowed by `allow`; `undefined` when
   * none apply. An O(1) lookup; the bucket is not copied, because buckets are replaced on change.
   */
  #select(name: string, kind: HookKind, allow?: (owner: string | undefined) => boolean): readonly Entry[] | undefined {
    const bucket = this.#buckets[kind].get(name)
    if (bucket === undefined || allow === undefined) return bucket
    const allowed = bucket.filter((entry) => allow(entry.owner))
    return allowed.length === 0 ? undefined : allowed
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
