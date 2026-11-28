/**
 * Engine-specific INSERT … ON CONFLICT / ON DUPLICATE KEY statements. Pure: SQL and bindings only.
 * Only engines whose syntax is known get SQL; any other dialect throws instead of guessing.
 */
import { FactoriaError } from '@factoria-js/core'
import type { Queryable } from '@factoria-js/database'
import type { QueryClient } from './contracts.ts'

/** The SQL runner behind a client: every Database and Transaction is one, but `QueryClient` only names `from`. */
export function queryableOf(client: QueryClient, where: string): Queryable {
  if (typeof (client as Partial<Queryable>).query !== 'function') throw new FactoriaError('FCT_E082', `${where} needs a Database or Transaction client that can run SQL.`)
  return client as unknown as Queryable
}
