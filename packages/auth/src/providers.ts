import type { AuthUser, IdTokenClaims, UserProvider } from './contracts.ts'

/** The part of an `@factoria-js/orm` model class the provider uses: `Model.find(id)`. */
export interface FindableModel {
  find(id: string | number | bigint): Promise<unknown>
}

export interface OrmUserProviderOptions<U extends AuthUser> {
  readonly findByCredentials?: UserProvider<U>['findByCredentials']
  /** Required for OIDC sign-in: look the user up by `claims.sub` or `claims.email`, creating it on first sign-in. Return `undefined` or `null` to refuse. */
  readonly findOrCreateFromClaims?: (claims: IdTokenClaims) => Promise<U | undefined | null>
}

/**
 * A {@link UserProvider} over an `@factoria-js/orm` model: `findById` is `Model.find(id)`. Token and OIDC
 * flows hand ids over as strings; the ORM casts them to the key column.
 *
 * ```ts
 * const users = ormUserProvider(User)
 * ```
 */
export function ormUserProvider<U extends AuthUser = AuthUser>(model: FindableModel, options: OrmUserProviderOptions<U> = {}): UserProvider<U> {
  return {
    async findById(id) {
      const found = await model.find(id)
      return found === null || found === undefined ? undefined : (found as U)
    },
    ...(options.findByCredentials === undefined ? {} : { findByCredentials: options.findByCredentials }),
    ...(options.findOrCreateFromClaims === undefined ? {} : { findOrCreateFromClaims: options.findOrCreateFromClaims }),
  }
}
