import { AssertionError } from 'node:assert'
import { inspect } from 'node:util'
import type { Emitter, EventName, Events } from '@factoria-js/core'
import type { EventsFake } from './contracts.ts'
import { wrapEmit } from './wrap-emit.ts'

const show = (payloads: readonly unknown[]): string =>
  payloads.length === 0 ? 'none' : payloads.map((payload) => inspect(payload, { depth: 4, breakLength: Infinity })).join(', ')

/**
 * Records every `emitter.emit` call. Listeners still run unless `options.swallow` is true.
 * Wraps `emit` on this emitter instance; `stop()` puts it back.
 */
export function fakeEvents(emitter: Emitter, options: { readonly swallow?: boolean } = {}): EventsFake & { stop(): void } {
  const recorded = new Map<string, unknown[]>()
  const stop = wrapEmit(emitter, (call, name, args) => {
    const list = recorded.get(name) ?? []
    list.push(args[0])
    recorded.set(name, list)
    return options.swallow === true ? Promise.resolve() : call()
  })
  const emitted = <K extends EventName>(event: K): readonly Events[K][] => [...(recorded.get(event) ?? [])] as Events[K][]
  return {
    emitted,
    assertEmitted(event, match) {
      const payloads = emitted(event)
      if (payloads.length === 0) {
        throw new AssertionError({ message: `Expected event "${event}" to be emitted, but it was not. Emitted payloads: none`, operator: 'assertEmitted' })
      }
      if (match !== undefined && !payloads.some((payload) => match(payload))) {
        throw new AssertionError({
          message: `Event "${event}" was emitted ${payloads.length} time(s), but no payload matched. Emitted payloads: ${show(payloads)}`,
          operator: 'assertEmitted',
        })
      }
    },
    assertNotEmitted(event) {
      const payloads = emitted(event)
      if (payloads.length > 0) {
        throw new AssertionError({
          message: `Expected event "${event}" not to be emitted, but it was ${payloads.length} time(s). Emitted payloads: ${show(payloads)}`,
          operator: 'assertNotEmitted',
        })
      }
    },
    clear: () => recorded.clear(),
    stop,
  }
}
