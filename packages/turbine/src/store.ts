import { isDeepStrictEqual } from 'node:util'
import { FactoriaError } from '@factoria-js/core'

/*
 * Structural mirror of `@factoria-js/cache`'s CacheStore and StoreConfig. Declared here so turbine never depends on
 * @factoria-js/cache at runtime; a type test assigns turbineStore() to the real StoreConfig to keep them in step.
 */
/** A cache store, structurally identical to `@factoria-js/cache`'s CacheStore. Returned by {@link turbineStore}'s `create`. */
export interface TurbineCacheStore {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown, ttlMs?: number): Promise<void>
  forget(key: string): Promise<boolean>
  increment(key: string, by?: number, ttlMs?: number): Promise<number>
  add(key: string, value: unknown, ttlMs?: number): Promise<boolean>
  flush(): Promise<void>
  forgetIfEquals(key: string, value: unknown): Promise<boolean>
  close?(): Promise<void>
}

/** A store configuration, structurally identical to `@factoria-js/cache`'s StoreConfig. Built by {@link turbineStore}. */
export interface TurbineStoreConfig {
  readonly create: (resolve: (name: string) => TurbineCacheStore) => TurbineCacheStore
}

/** Options of {@link turbineStore}. */
export interface TurbineStoreOptions {
  /**
   * What to use outside Turbine (no primary to talk to). `'memory'` (default) keeps an in-process store with the
   * same semantics, so `fct serve` and tests work; `'error'` throws FCT_E171 when the store is created.
   */
  readonly fallback?: 'memory' | 'error'
  /** How long a worker waits for the primary to answer one operation, in ms. Default 5000. */
  readonly timeoutMs?: number
}

/** The operations a worker may send to the primary. */
export type StoreOp = 'get' | 'put' | 'forget' | 'increment' | 'add' | 'flush' | 'forgetIfEquals'

/** The message a worker sends to the primary for one store operation. */
export interface StoreRequest {
  readonly turbine: 'store'
  readonly id: number
  readonly op: StoreOp
  readonly key?: string
  readonly value?: unknown
  readonly by?: number
  readonly ttlMs?: number
}

/** The primary's reply to one {@link StoreRequest}. */
export interface StoreReply {
  readonly turbine: 'store:reply'
  readonly id: number
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: string
}

interface MemoryEntry {
  value: unknown
  expiresAt: number | undefined
}

function expiry(ttlMs: number | undefined): number | undefined {
  if (ttlMs === undefined) return undefined
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new Error(`The store ttl must be a non-negative number of milliseconds, got ${String(ttlMs)}.`)
  return Date.now() + ttlMs
}

/**
 * The map that lives in the primary (and, outside Turbine, in the local fallback). Only one event loop calls
 * `handle`, so every operation is atomic. Values are structured-cloned in and out, as in `@factoria-js/cache`'s memory store,
 * unless `clone` is false: a value that arrived over IPC was already copied by the channel, so the primary keeps it as is.
 */
export function createPrimaryStore(maxEntries: number, options: { readonly clone?: boolean } = {}): { handle(request: StoreRequest): unknown } {
  const clone = options.clone ?? true
  const copy = <T>(value: T): T => (clone ? structuredClone(value) : value)
  const entries = new Map<string, MemoryEntry>()
  const live = (key: string): MemoryEntry | undefined => {
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      entries.delete(key)
      return undefined
    }
    return entry
  }
  // On overflow evict expired entries first, then the oldest insertion.
  const set = (key: string, entry: MemoryEntry): void => {
    if (!entries.has(key) && entries.size >= maxEntries) {
      const now = Date.now()
      for (const [candidate, value] of entries) {
        if (value.expiresAt !== undefined && value.expiresAt <= now) entries.delete(candidate)
      }
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
    }
    entries.set(key, entry)
  }
  return {
    handle(request) {
      const key = request.key ?? ''
      switch (request.op) {
        case 'get': {
          const entry = live(key)
          return entry === undefined ? undefined : copy(entry.value)
        }
        case 'put':
          set(key, { value: copy(request.value), expiresAt: expiry(request.ttlMs) })
          return null
        case 'forget': {
          const existed = live(key) !== undefined
          entries.delete(key)
          return existed
        }
        case 'increment': {
          const by = request.by ?? 1
          const entry = live(key)
          if (entry === undefined) {
            set(key, { value: by, expiresAt: expiry(request.ttlMs) })
            return by
          }
          if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
            throw new Error(`Cannot increment "${key}": the stored value is not a number.`)
          }
          entry.value += by
          return entry.value
        }
        case 'add': {
          if (live(key) !== undefined) return false
          set(key, { value: copy(request.value), expiresAt: expiry(request.ttlMs) })
          return true
        }
        case 'flush':
          entries.clear()
          return null
        case 'forgetIfEquals': {
          const entry = live(key)
          if (entry === undefined || !isDeepStrictEqual(entry.value, request.value)) return false
          entries.delete(key)
          return true
        }
      }
    },
  }
}

/** Runs one operation against a local primary map, as a promise, the way the IPC client does. */
function localStore(): TurbineCacheStore {
  const primary = createPrimaryStore(Number.MAX_SAFE_INTEGER)
  const call = <T>(request: Omit<StoreRequest, 'turbine' | 'id'>): Promise<T> =>
    new Promise<T>((resolve) => resolve(primary.handle({ turbine: 'store', id: 0, ...request }) as T))
  return {
    get: (key) => call({ op: 'get', key }),
    put: (key, value, ttlMs) => call<null>({ op: 'put', key, value, ttlMs }).then(() => undefined),
    forget: (key) => call({ op: 'forget', key }),
    increment: (key, by = 1, ttlMs) => call({ op: 'increment', key, by, ttlMs }),
    add: (key, value, ttlMs) => call({ op: 'add', key, value, ttlMs }),
    flush: () => call<null>({ op: 'flush' }).then(() => undefined),
    forgetIfEquals: (key, value) => call({ op: 'forgetIfEquals', key, value }),
  }
}

interface Waiter {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

// One table of waiting operations per worker process, shared by every store the process creates.
const waiting = new Map<number, Waiter>()
let nextId = 0
let listening = false

function listen(): void {
  if (listening) return
  listening = true
  process.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null) return
    const reply = message as Partial<StoreReply>
    if (reply.turbine !== 'store:reply' || typeof reply.id !== 'number') return
    const waiter = waiting.get(reply.id)
    if (waiter === undefined) return
    waiting.delete(reply.id)
    clearTimeout(waiter.timer)
    if (reply.ok) waiter.resolve(reply.result)
    else waiter.reject(new FactoriaError('FCT_E171', reply.error ?? 'Turbine store operation failed'))
  })
  process.on('disconnect', () => {
    for (const [id, waiter] of waiting) {
      waiting.delete(id)
      clearTimeout(waiter.timer)
      waiter.reject(new FactoriaError('FCT_E171', 'Turbine primary disconnected before the store answered'))
    }
  })
}

/** Values cross IPC as JSON: `undefined` and functions would be dropped, so they are refused before anything is sent. */
function json(key: string, value: unknown): void {
  if (value === undefined || JSON.stringify(value) === undefined) {
    throw new FactoriaError('FCT_E171', `The Turbine store value for "${key}" must be JSON-compatible: undefined and functions cannot be sent to the primary.`)
  }
}

/**
 * A worker-side client: each operation is one IPC message to the primary, answered by `store:reply`. Values cross
 * IPC as JSON, so they must be JSON-compatible: `undefined` and functions are rejected before they are sent.
 */
function ipcStore(timeoutMs: number): TurbineCacheStore {
  listen()
  const call = <T>(request: Omit<StoreRequest, 'turbine' | 'id'>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = ++nextId
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new FactoriaError('FCT_E171', 'Turbine store did not answer'))
      }, timeoutMs)
      waiting.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
      const fail = (error: unknown): void => {
        if (!waiting.delete(id)) return
        clearTimeout(timer)
        reject(new FactoriaError('FCT_E171', error instanceof Error ? error.message : String(error), { cause: error }))
      }
      try {
        // A write to a channel that just closed fails asynchronously (EPIPE) through this callback.
        process.send!({ turbine: 'store', id, ...request } satisfies StoreRequest, (error: Error | null) => {
          if (error !== null) fail(error)
        })
      } catch (error) {
        fail(error)
      }
    })
  return {
    get: (key) => call({ op: 'get', key }),
    put(key, value, ttlMs) {
      json(key, value)
      return call<null>({ op: 'put', key, value, ttlMs }).then(() => undefined)
    },
    forget: (key) => call({ op: 'forget', key }),
    increment: (key, by = 1, ttlMs) => call({ op: 'increment', key, by, ttlMs }),
    add(key, value, ttlMs) {
      json(key, value)
      return call({ op: 'add', key, value, ttlMs })
    },
    flush: () => call<null>({ op: 'flush' }).then(() => undefined),
    forgetIfEquals(key, value) {
      json(key, value)
      return call({ op: 'forgetIfEquals', key, value })
    },
  }
}

/**
 * A cache store shared by every Turbine worker. Its data lives in the primary, so all workers see the same keys and
 * each operation is atomic across them. Values must be JSON-compatible. Outside Turbine it uses an in-process store
 * with the same semantics (`fallback: 'memory'`, the default), or throws FCT_E171 (`fallback: 'error'`).
 * Use it as `cache({ stores: { shared: turbineStore() } })`.
 */
export function turbineStore(options: TurbineStoreOptions = {}): TurbineStoreConfig {
  const fallback = options.fallback ?? 'memory'
  const timeoutMs = options.timeoutMs ?? 5000
  return {
    create() {
      // TURBINE_WORKER is set only by the supervisor's fork: an IPC channel alone (PM2, child_process.fork) is not Turbine.
      if (process.env.TURBINE_WORKER !== undefined && typeof process.send === 'function' && process.connected) return ipcStore(timeoutMs)
      if (fallback === 'error') {
        throw new FactoriaError('FCT_E171', 'turbineStore() needs a Turbine worker; run the app under `fct turbine:start`, or use fallback "memory".')
      }
      return localStore()
    },
  }
}
