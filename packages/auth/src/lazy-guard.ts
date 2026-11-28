import { FactoriaError } from '@factoria-js/core'
import type { Guard, GuardDependencies } from './contracts.ts'

/**
 * A guard whose real implementation is built on first use. `kind` is fixed now, so `auth()` can take the guard
 * before the code that builds it has run. `factory` runs at most once per successful build, on the first
 * `authenticate`; concurrent first calls share that run. A failed or rejected build is retried on the next call.
 * The built guard's `kind` must equal `kind`, else `authenticate` fails with FCT_E024 (500): a configuration error, not a 401.
 *
 * ```ts
 * auth({ guards: { api: lazyGuard('token', async () => tokenGuard({ provider: await loadProvider() })) }, default: 'api' })
 * ```
 */
export function lazyGuard(kind: Guard['kind'], factory: () => Guard | Promise<Guard>): Guard {
  let dependencies: GuardDependencies | undefined
  let real: Guard | undefined
  let building: Promise<Guard> | undefined

  const build = (): Promise<Guard> => {
    building ??= Promise.resolve()
      .then(factory)
      .then((guard) => {
        if (guard.kind !== kind) {
          throw new FactoriaError('FCT_E024', `lazyGuard declared kind "${kind}" but its factory built a "${guard.kind}" guard.`)
        }
        if (dependencies !== undefined) guard.attach?.(dependencies)
        real = guard
        return guard
      })
    building.catch(() => {
      building = undefined
    })
    return building
  }

  return {
    kind,
    attach(next) {
      dependencies = next
      // Before the real guard exists, `build` hands it the stored dependencies; afterwards forward directly.
      real?.attach?.(next)
    },
    async authenticate(ctx) {
      return (await build()).authenticate(ctx)
    },
  }
}
