import { FactoriaError } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Middleware } from '@factoria-js/http'
import type { FormTrap, FormTrapOptions, FormTrapReason } from './contracts.ts'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function mediaType(headers: Headers): string {
  return (headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

/**
 * The submitted fields, read from a clone so the body the kernel parses later is untouched. The kernel has
 * already capped the stream at the route's body limit. Anything that is not a form or a JSON object is `{}`,
 * which the check reports as `trap-missing`.
 */
async function submitted(ctx: HttpContext): Promise<Record<string, unknown>> {
  const type = mediaType(ctx.headers)
  try {
    if (type === 'application/x-www-form-urlencoded' || type === 'multipart/form-data') {
      const fields: Record<string, unknown> = Object.create(null)
      for (const [key, value] of await ctx.request.clone().formData()) {
        if (typeof value !== 'string') continue
        const previous = fields[key]
        fields[key] = previous === undefined ? value : [...(Array.isArray(previous) ? previous : [previous]), value]
      }
      return fields
    }
    if (type === 'application/json' || type.endsWith('+json')) {
      const parsed: unknown = await ctx.request.clone().json()
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? Object.assign(Object.create(null), parsed) : {}
    }
  } catch {
    // A malformed body has no readable trap field; the check below calls that spam.
  }
  return {}
}

/**
 * The `formTrap` middleware. State-changing requests (anything but GET, HEAD, OPTIONS) must carry an empty
 * trap field and a render time at least `minSeconds` old; otherwise the request never reaches the handler.
 */
export function formTrapMiddleware(trap: FormTrap, options: FormTrapOptions = {}): Middleware {
  const respond = options.respond ?? 'blank'

  async function caught(ctx: HttpContext, reason: FormTrapReason): Promise<Response> {
    options.logger?.warn('form-trap: submission treated as spam', { reason, method: ctx.method, path: ctx.url.pathname, requestId: ctx.requestId })
    await options.onSpam?.(ctx, reason)
    if (typeof respond === 'function') return respond(ctx, reason)
    if (respond === 'blank') return new Response(null, { status: 200 })
    const error = new FactoriaError('FCT_E137', 'The form submission was rejected.', { meta: { reason } })
    return new Response(JSON.stringify(error.toProblem(ctx.requestId)), { status: error.status, headers: { 'content-type': 'application/problem+json' } })
  }

  return async (ctx, next) => {
    if (options.enabled === false || SAFE_METHODS.has(ctx.method)) return next()
    const reason = trap.check(await submitted(ctx))
    return reason === undefined ? next() : caught(ctx, reason)
  }
}
