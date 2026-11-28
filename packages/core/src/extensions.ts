import type { Extend, ExtensionArgs, ExtensionEntry, ExtensionPoint, ExtensionRegistry } from './contracts.ts'

interface StoredEntry {
  readonly point: string
  readonly owner: string
  readonly args: readonly unknown[]
}

const stores = new WeakMap<ExtensionRegistry, StoredEntry[]>()

/**
 * Creates the registry behind `extend.*`.
 *
 * `bind(owner)` returns a `Proxy` rather than an object with one method per point. Extension
 * points are open: packages add their own through `declare module '@factoria-js/core'`, so core
 * cannot list them at runtime, and any `extend.<point>(...)` call must be accepted.
 */
export function createExtensionRegistry(): ExtensionRegistry {
  const entries: StoredEntry[] = []
  const add = (point: string, owner: string, args: readonly unknown[]): void => {
    entries.push({ point, owner, args })
  }

  const registry: ExtensionRegistry = {
    add: <K extends ExtensionPoint>(point: K, owner: string, ...args: ExtensionArgs<K>) => add(point, owner, args),
    get: <K extends ExtensionPoint>(point: K) =>
      entries.filter((entry) => entry.point === point).map((entry) => ({ owner: entry.owner, args: entry.args })) as unknown as readonly ExtensionEntry<K>[],
    bind: (owner) =>
      new Proxy(Object.create(null) as object, {
        get(_target, property) {
          // `then` stays undefined so a bound `extend` is never mistaken for a thenable.
          if (typeof property !== 'string' || property === 'then') return undefined
          return (...args: unknown[]) => add(property, owner, args)
        },
      }) as Extend,
  }
  stores.set(registry, entries)
  return registry
}

/**
 * Every registration of every point, for `plugins` introspection.
 * @internal
 */
export function listExtensions(registry: ExtensionRegistry): readonly StoredEntry[] {
  return stores.get(registry) ?? []
}
