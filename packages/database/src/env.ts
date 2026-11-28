import { Env } from '@factoria-js/core'
import type { EnvRule } from '@factoria-js/core'

/** The variable name without the `DB_` or `DATABASE_` part that a prefix replaces. */
type Stripped<K extends string> = K extends `DB_${infer Rest}` ? Rest : K extends `DATABASE_${infer Rest}` ? Rest : K

/** A variable name with the prefix applied, as `databaseFromEnv()` names it. */
type Named<P extends string | undefined, K extends string> = P extends string ? `${P}${Stripped<K>}` : K

/** The `Env` rules of `databaseEnv()`, keyed by the variable names `databaseFromEnv()` reads for that prefix. */
export type DatabaseEnvRules<P extends string | undefined = undefined> = Record<Named<P, 'DB_CONNECTION'>, EnvRule<string | undefined>> &
  Record<Named<P, 'DATABASE_URL'>, EnvRule<string | undefined>> &
  Record<Named<P, 'DB_HOST'>, EnvRule<string | undefined>> &
  Record<Named<P, 'DB_PORT'>, EnvRule<number | undefined>> &
  Record<Named<P, 'DB_DATABASE'>, EnvRule<string | undefined>> &
  Record<Named<P, 'DB_USERNAME'>, EnvRule<string | undefined>> &
  Record<Named<P, 'DB_PASSWORD'>, EnvRule<string | undefined>> &
  Record<Named<P, 'DB_POOL_MAX'>, EnvRule<number | undefined>>

/**
 * The variables `databaseFromEnv()` reads, as optional `Env` rules to spread into `defineEnv()`:
 * `defineEnv({ ...databaseEnv(), APP_NAME: Env.string() })`. `prefix` names them as `databaseFromEnv()` does
 * (`prefix: 'ARCHIVE_'` gives `ARCHIVE_CONNECTION`, `ARCHIVE_HOST`, …). `DATABASE_URL` and `DB_PASSWORD` are secret,
 * so they are never shown in `fct env:check` output or in an error. `DB_PORT` is a whole number from 1 to 65535, and
 * `DB_POOL_MAX` is a whole number ≥ 1. The URL is not checked with `Env.url`, so any URL that `databaseFromEnv()` accepts still passes.
 */
export function databaseEnv<const P extends string | undefined = undefined>(options: { readonly prefix?: P } = {}): DatabaseEnvRules<P> {
  const name = (key: string): string => (options.prefix === undefined ? key : `${options.prefix}${key.replace(/^(DB_|DATABASE_)/, '')}`)
  return {
    [name('DB_CONNECTION')]: Env.string({ optional: true }),
    [name('DATABASE_URL')]: Env.secret({ optional: true }),
    [name('DB_HOST')]: Env.string({ optional: true }),
    [name('DB_PORT')]: Env.number({ optional: true, int: true, min: 1, max: 65535 }),
    [name('DB_DATABASE')]: Env.string({ optional: true }),
    [name('DB_USERNAME')]: Env.string({ optional: true }),
    [name('DB_PASSWORD')]: Env.secret({ optional: true }),
    [name('DB_POOL_MAX')]: Env.number({ optional: true, int: true, min: 1 }),
  } as DatabaseEnvRules<P>
}
