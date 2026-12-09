import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { FactoriaError } from './errors.ts'
import type { Logger, RequestContext } from './contracts.ts'

const storage = new AsyncLocalStorage<RequestContext>()
const requestBound = new WeakSet<object>()
const warned = new WeakSet<object>()
/**
 * Disposers of transients created while a request was active, in creation order. Keyed by context
 * (not stored in `locals`), so a child context created from `locals` never inherits them.
 */
const contextDisposables = new WeakMap<RequestContext, Array<() => unknown>>()

/** Runs `fn` with `ctx` as the current request context; it survives `await`, timers and queued work. */
export function runWithContext<R>(ctx: RequestContext, fn: () => R): R {
  return storage.run(ctx, fn)
}

/** The context of the request being handled, or `undefined` outside a request. */
export function currentContext(): RequestContext | undefined {
  return storage.getStore()
}

/** Like `currentContext()` but throws FCT_E005 when no request is active. */
export function requireContext(): RequestContext {
  const ctx = storage.getStore()
  if (ctx === undefined) {
    throw new FactoriaError('FCT_E005', 'No request context is active. Call this inside a request handler or runWithContext().')
  }
  return ctx
}

/**
 * Who is acting in the current request or job: the authenticated user, an API client, a system task.
 * Serializable on purpose, so `@factoria-js/queue` can store it with a dispatched job and restore it in
 * the worker (audit columns such as `created_by` stay filled in background jobs).
 */
export interface Actor {
  readonly id: string | number
  /** What kind of actor, e.g. `'user'`, `'client'`, `'system'`. */
  readonly type?: string
  /** A display name, for logs and audit trails. */
  readonly name?: string
}

const ACTOR = Symbol.for('factoria.context.actor')

/** A plain copy of `value` with only the actor fields, or `undefined` when it is not an actor. */
function toActor(value: unknown): Actor | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { id, type, name } = value as Record<string, unknown>
  if (typeof id !== 'string' && typeof id !== 'number') return undefined
  return {
    id,
    ...(typeof type === 'string' ? { type } : {}),
    ...(typeof name === 'string' ? { name } : {}),
  }
}

/** The locals key of the `memo()` cache. Shared with memo.ts; not part of the public API. */
export const MEMO_LOCALS_KEY = Symbol.for('factoria.context.memo')

/**
 * Locals that belong to one context and are never carried into a child context by
 * `createRequestContext({ locals })`: the `memo()` cache (a child computes for itself).
 */
const PER_CONTEXT_LOCALS: ReadonlySet<symbol> = new Set([MEMO_LOCALS_KEY])

/**
 * Creates a request context (and marks it request-bound for the captured-request warning).
 *
 * `locals` seeds the new context with a copy of another context's locals (for example a job run
 * inline for a request, which must still see the request's tenant). The copy is shallow and
 * independent: writes in the new context do not reach the source. `memo()` entries are not copied.
 * `actor` is applied after the copy, so it wins over a copied actor.
 */
export function createRequestContext(
  init: {
    readonly requestId?: string
    readonly traceId?: string
    readonly locale?: string
    readonly actor?: Actor
    readonly locals?: ReadonlyMap<string | symbol, unknown>
  } = {},
): RequestContext {
  const locals = new Map<string | symbol, unknown>()
  for (const [key, value] of init.locals ?? []) if (typeof key === 'string' || !PER_CONTEXT_LOCALS.has(key)) locals.set(key, value)
  const ctx: RequestContext = {
    requestId: init.requestId ?? randomUUID(),
    startedAt: Date.now(),
    locals,
    ...(init.traceId === undefined ? {} : { traceId: init.traceId }),
    ...(init.locale === undefined ? {} : { locale: init.locale }),
  }
  if (init.actor !== undefined) setActorOn(ctx, init.actor)
  return markRequestBound(ctx)
}

function setActorOn(ctx: RequestContext, actor: Actor | undefined): void {
  if (actor === undefined) {
    ctx.locals.delete(ACTOR)
    return
  }
  const copy = toActor(actor)
  if (copy === undefined) throw new TypeError('An actor needs an `id` that is a string or a number.')
  ctx.locals.set(ACTOR, Object.freeze(copy))
}

/**
 * Sets who is acting for the rest of the current request (`undefined` clears it). Only `id`, `type`
 * and `name` are kept, as a frozen copy.
 * @throws FactoriaError FCT_E005 outside a request context.
 */
export function setActor(actor: Actor | undefined): void {
  setActorOn(requireContext(), actor)
}

/** The actor of the current request or job, or `undefined` when none was set or no context is active. */
export function currentActor(): Actor | undefined {
  return currentContext()?.locals.get(ACTOR) as Actor | undefined
}

/** Registers `dispose` to run when `ctx` is disposed with `disposeRequestContext()`. */
export function registerContextDisposable(ctx: RequestContext, dispose: () => unknown): void {
  const list = contextDisposables.get(ctx)
  if (list === undefined) contextDisposables.set(ctx, [dispose])
  else list.push(dispose)
}

/**
 * Runs the disposers registered on `ctx` in reverse creation order. The list is drained first, so a
 * second call does nothing. A failing disposer does not stop the rest; the errors are rethrown together
 * as an AggregateError, like `container.dispose()`.
 */
export async function disposeRequestContext(ctx: RequestContext): Promise<void> {
  const pending = contextDisposables.get(ctx)
  if (pending === undefined) return
  contextDisposables.delete(ctx)
  const errors: unknown[] = []
  for (const dispose of pending.toReversed()) {
    try {
      await dispose()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, `Failed to dispose ${errors.length} request-scoped service(s)`)
}

/** Marks an object as living only for one request, so storing it on a singleton can be flagged. */
export function markRequestBound<T extends object>(value: T): T {
  requestBound.add(value)
  return value
}

function findRequestBound(value: unknown): object | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  if (requestBound.has(value)) return value
  // One level of fields: enough to catch `this.ctx = ctx` on a singleton.
  return Object.values(value).find((field): field is object => typeof field === 'object' && field !== null && requestBound.has(field))
}

/**
 * logs one warning (outside production) when `value`, or one of its own fields,
 * is a request-bound object held by the singleton `owner`. Returns true when it warned.
 */
export function warnIfCaptured(
  owner: string,
  value: unknown,
  logger: Logger,
  options: { readonly production?: boolean } = {},
): boolean {
  const production = options.production ?? process.env.NODE_ENV === 'production'
  if (production) return false
  const captured = findRequestBound(value)
  if (captured === undefined || warned.has(captured)) return false
  warned.add(captured)
  logger.warn({ owner }, `Request-bound object captured by singleton "${owner}". Read per-request data through currentContext() instead of storing it.`)
  return true
}
