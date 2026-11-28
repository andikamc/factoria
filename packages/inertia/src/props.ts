import { FactoriaError } from '@factoria-js/core'

type Resolver = () => unknown

/** A prop with special loading rules. Create it with {@link optional}, {@link always} or {@link defer}. */
export class PropMarker {
  readonly kind: 'optional' | 'always' | 'defer'
  readonly resolve: Resolver
  readonly group: string

  constructor(kind: 'optional' | 'always' | 'defer', resolve: Resolver, group = 'default') {
    this.kind = kind
    this.resolve = resolve
    this.group = group
  }
}

/** Loaded only when a partial reload asks for it by name. */
export function optional(resolve: Resolver): PropMarker {
  return new PropMarker('optional', resolve)
}

/** Loaded on every visit, also when a partial reload did not list it. */
export function always(value: unknown): PropMarker {
  return new PropMarker('always', typeof value === 'function' ? (value as Resolver) : () => value)
}

/** Left out of the first render; the client fetches it right after (v2 deferred props), in `group`. */
export function defer(resolve: Resolver, group = 'default'): PropMarker {
  return new PropMarker('defer', resolve, group)
}

export interface PartialRequest {
  readonly only: readonly string[] | undefined
  readonly except: readonly string[]
}

const csv = (value: string | null): string[] => (value === null ? [] : value.split(',').map((item) => item.trim()).filter((item) => item !== ''))

/** The partial reload described by the request headers, or `undefined` for a full visit. */
export function partialOf(headers: Headers, component: string): PartialRequest | undefined {
  if (headers.get('x-inertia-partial-component') !== component) return undefined
  const only = csv(headers.get('x-inertia-partial-data'))
  const except = csv(headers.get('x-inertia-partial-except'))
  if (only.length === 0 && except.length === 0) return undefined
  return { only: only.length === 0 ? undefined : only, except }
}

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Resolves props for one page. Plain values are kept, functions are called (lazy props, awaited),
 * `optional` props need a partial reload that names them, `defer` props are listed in `deferredProps`.
 */
export async function resolveProps(
  props: Readonly<Record<string, unknown>>,
  partial: PartialRequest | undefined,
): Promise<{ readonly props: Record<string, unknown>; readonly deferred: Record<string, string[]> }> {
  const out = Object.create(null) as Record<string, unknown>
  const deferred: Record<string, string[]> = {}
  for (const [key, raw] of Object.entries(props)) {
    if (FORBIDDEN.has(key)) throw new FactoriaError('FCT_E109', `inertia: "${key}" is not allowed as a prop name.`)
    const marker = raw instanceof PropMarker ? raw : undefined
    const requested = partial === undefined ? undefined : (partial.only === undefined || partial.only.includes(key)) && !partial.except.includes(key)
    if (marker?.kind === 'always') {
      out[key] = await marker.resolve()
      continue
    }
    if (marker?.kind === 'optional') {
      if (requested === true && partial?.only?.includes(key) === true) out[key] = await marker.resolve()
      continue
    }
    if (marker?.kind === 'defer') {
      if (requested === true && partial?.only?.includes(key) === true) out[key] = await marker.resolve()
      else if (partial === undefined) (deferred[marker.group] ??= []).push(key)
      continue
    }
    if (partial !== undefined && requested !== true) continue
    out[key] = typeof raw === 'function' ? await (raw as Resolver)() : raw
  }
  return { props: out, deferred }
}
