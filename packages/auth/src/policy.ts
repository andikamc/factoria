import type { HttpContext } from '@factoria-js/core'
import type { Policy, PolicyRule } from './contracts.ts'
import { authOf, forbidden } from './errors.ts'

/**
 * Declares the rules for one kind of resource. A rule gets the signed-in user and the resource and
 * returns `true` to allow.
 *
 * ```ts
 * const postPolicy = definePolicy({ update: (user: User, post: Post) => user.id === post.userId })
 * ```
 */
export function definePolicy<const P extends Readonly<Record<string, PolicyRule>>>(rules: P): P {
  return Object.freeze({ ...rules })
}

/**
 * Checks `policy[action]` for the caller of `ctx` and throws FCT_E094 (403) unless it returns `true`.
 * No signed-in user is FCT_E093; an unknown action, a rule that returns anything but `true`, and a rule
 * that throws all deny (a broken rule must never let a request through).
 */
export async function authorize<P extends Policy>(ctx: HttpContext, policy: P, action: keyof P & string, resource?: unknown): Promise<void> {
  const { user } = authOf(ctx)
  const rule = Object.hasOwn(policy, action) ? policy[action] : undefined
  let allowed = false
  if (rule !== undefined) {
    try {
      allowed = (await rule(user, resource)) === true
    } catch (error) {
      throw forbidden(`The "${action}" policy rule failed, so the action was denied.`, { action, cause: error instanceof Error ? error.message : String(error) })
    }
  }
  if (!allowed) throw forbidden(`You are not allowed to ${action} this resource.`, { action, userId: user.id })
}

/**
 * Wraps a route handler so the policy check runs immediately before it, whatever middleware the route
 * has: a route that forgot the `auth` middleware is still refused (FCT_E093), and a signed-in user the
 * policy does not allow gets FCT_E094. The resource is loaded first, so a rule can compare it with the user.
 *
 * ```ts
 * router.put('/posts/:id', guarded(postPolicy, 'update', (ctx) => posts.find(ctx.params.id), (ctx, post) => save(post)))
 * ```
 */
export function guarded<P extends Policy, R, T, C extends HttpContext = HttpContext>(
  policy: P,
  action: keyof P & string,
  loadResource: (ctx: C) => R | Promise<R>,
  handler: (ctx: C, resource: R) => T | Promise<T>,
): (ctx: C) => Promise<T> {
  return async (ctx) => {
    // Authenticate first so an anonymous caller never learns whether the resource exists.
    authOf(ctx)
    const resource = await loadResource(ctx)
    await authorize(ctx, policy, action, resource)
    return handler(ctx, resource)
  }
}
