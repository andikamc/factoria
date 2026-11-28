import type { HookArgs, HookName, HookRegistry } from '@factoria-js/core'
import type { HookRecorder } from './contracts.ts'
import { wrapEmit } from './wrap-emit.ts'

/**
 * Records the arguments of every `on` emission (`registry.emit`) of any hook name, including hooks
 * augmented by other packages. Wraps `emit` on this registry instance; `stop()` puts it back.
 */
export function recordHooks(registry: HookRegistry): HookRecorder & { stop(): void } {
  const recorded = new Map<string, unknown[][]>()
  const record = (call: () => Promise<void>, name: string, args: unknown[]): Promise<void> => {
    const list = recorded.get(name) ?? []
    list.push(args)
    recorded.set(name, list)
    return call()
  }
  const stopRegistry = wrapEmit(registry, record)

  // Emitters from `registry.scoped()` (used by the HTTP kernel when route-scoped plugins exist)
  // do not go through `registry.emit`, so each one is wrapped as it is created.
  const holder = registry as { scoped: HookRegistry['scoped'] }
  const originalScoped = holder.scoped
  const hadOwnScoped = Object.hasOwn(registry, 'scoped')
  const scopedStops: (() => void)[] = []
  let recording = true
  const scoped: HookRegistry['scoped'] = (allow) => {
    const emitter = originalScoped.call(registry, allow)
    if (recording) scopedStops.push(wrapEmit(emitter, record))
    return emitter
  }
  holder.scoped = scoped

  const stop = (): void => {
    if (!recording) return
    recording = false
    stopRegistry()
    for (const stopScoped of scopedStops.splice(0)) stopScoped()
    if (holder.scoped === scoped) {
      if (hadOwnScoped) holder.scoped = originalScoped
      else delete (holder as { scoped?: unknown }).scoped
    }
  }
  return {
    calls: <K extends HookName>(name: K) => [...(recorded.get(name) ?? [])] as unknown as readonly HookArgs<K>[],
    count: (name) => recorded.get(name)?.length ?? 0,
    clear: () => recorded.clear(),
    stop,
  }
}
