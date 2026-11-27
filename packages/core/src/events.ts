import type { Emitter, EventListener, EventName, Events, Unsubscribe } from './contracts.ts'

interface Registration {
  /** What the caller passed; `off()` matches on it. */
  readonly listener: unknown
  readonly call: (payload: unknown) => void | Promise<void>
  readonly once: boolean
}

/** Typed in-process event emitter. Listeners run sequentially and are awaited. */
export class EventEmitter implements Emitter {
  readonly #listeners = new Map<string, Registration[]>()

  on<K extends EventName>(event: K, listener: EventListener<K>): Unsubscribe {
    return this.#add(event, listener, false)
  }

  once<K extends EventName>(event: K, listener: EventListener<K>): Unsubscribe {
    return this.#add(event, listener, true)
  }

  off<K extends EventName>(event: K, listener: EventListener<K>): void {
    const list = this.#listeners.get(event)
    const index = list?.findIndex((registration) => registration.listener === listener) ?? -1
    if (list !== undefined && index !== -1) list.splice(index, 1)
  }

  /** Calls every listener in order; rejects with the first error only after all of them ran. */
  async emit<K extends EventName>(event: K, payload: Events[K]): Promise<void> {
    const snapshot = [...(this.#listeners.get(event) ?? [])]
    const failures: unknown[] = []
    for (const registration of snapshot) {
      if (registration.once) this.#remove(event, registration)
      try {
        await registration.call(payload)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) throw failures[0]
  }

  listenerCount(event: EventName): number {
    return this.#listeners.get(event)?.length ?? 0
  }

  clear(event?: EventName): void {
    if (event === undefined) this.#listeners.clear()
    else this.#listeners.delete(event)
  }

  #add(event: string, listener: unknown, once: boolean): Unsubscribe {
    const registration: Registration = { listener, call: listener as Registration['call'], once }
    const list = this.#listeners.get(event) ?? []
    list.push(registration)
    this.#listeners.set(event, list)
    return () => this.#remove(event, registration)
  }

  #remove(event: string, registration: Registration): void {
    const list = this.#listeners.get(event)
    const index = list?.indexOf(registration) ?? -1
    if (list !== undefined && index !== -1) list.splice(index, 1)
  }
}
