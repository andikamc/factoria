import { MEMO_LOCALS_KEY as MEMO, currentContext } from './context.ts'

/**
 * Computes `compute()` once per `key` for the lifetime of the current request context and returns
 * the same promise to every later or concurrent caller in that request. There is no TTL: the value
 * lives exactly as long as the context.
 *
 * Outside a request context (a queue worker between jobs, a script, a boot hook) nothing is cached:
 * `compute()` runs on every call, so values never leak from one user to the next.
 *
 * A rejected computation is forgotten, so a later call in the same request tries again; callers that
 * were already sharing the promise see the rejection.
 */
export function memo<T>(key: string, compute: () => Promise<T> | T): Promise<T> {
  const ctx = currentContext()
  if (ctx === undefined) return Promise.resolve().then(compute)
  let entries = ctx.locals.get(MEMO) as Map<string, Promise<unknown>> | undefined
  if (entries === undefined) {
    entries = new Map()
    ctx.locals.set(MEMO, entries)
  }
  const existing = entries.get(key)
  if (existing !== undefined) return existing as Promise<T>
  const table = entries
  const pending = Promise.resolve().then(compute)
  table.set(key, pending)
  pending.catch(() => {
    if (table.get(key) === pending) table.delete(key)
  })
  return pending
}
