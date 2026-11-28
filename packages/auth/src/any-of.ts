import { FactoriaError } from '@factoria-js/core'
import type { Guard, GuardDependencies } from './contracts.ts'

/**
 * Composite guard that tries each inner guard in order and uses the first that authenticates.
 * Pass an optional guard name as the first argument; otherwise `kind` joins the inner kinds with `|`.
 */
export function anyOf(...guards: readonly Guard[]): Guard
export function anyOf(kind: string, ...guards: readonly Guard[]): Guard
export function anyOf(first: string | Guard, ...rest: readonly Guard[]): Guard {
  const hasName = typeof first === 'string'
  const rawGuards = hasName ? rest : [first, ...rest].filter((item): item is Guard => item !== undefined)
  if (rawGuards.length === 0) {
    throw new FactoriaError('FCT_E024', '[@factoria-js/auth] anyOf() requires at least one guard.')
  }
  const kind = hasName ? first.trim() : rawGuards.map((guard) => guard.kind).join('|')
  if (kind === '') {
    throw new FactoriaError('FCT_E024', '[@factoria-js/auth] anyOf() guard name must be non-empty.')
  }
  const list = [...rawGuards]

  return {
    kind,
    attach(dependencies: GuardDependencies) {
      for (const guard of list) guard.attach?.(dependencies)
    },
    async authenticate(ctx) {
      for (const guard of list) {
        const result = await guard.authenticate(ctx)
        if (result !== undefined) return result
      }
      return undefined
    },
  }
}
