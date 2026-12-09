import { InjectionToken, inject, isFactoriaError } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'
import type { Database } from '@factoria-js/database'

/** What models read from the ORM plugin: their database, lazy-loading mode and logger. */
export interface OrmRuntime {
  db: Database | undefined
  lazyLoading: 'throw' | 'log'
  logger: Logger | undefined
}

/** Bound on each app's container by the `orm()` plugin, so two apps in one process never share a runtime. */
export const OrmRuntimeToken = new InjectionToken<OrmRuntime>('OrmRuntime')

/**
 * Resolves `token` from the running app's container. `inject()` throws FCT_E005 outside `container.run()` and
 * FCT_E003 when that container never bound the token (`orm()` not booted there). Both mean "no scoped value",
 * so the result is undefined and the caller falls back to the module-level value. Any other error propagates.
 */
export function scopedValue<T>(token: InjectionToken<T>): T | undefined {
  try {
    return inject(token)
  } catch (error) {
    if (isFactoriaError(error) && (error.code === 'FCT_E005' || error.code === 'FCT_E003')) return undefined
    throw error
  }
}
