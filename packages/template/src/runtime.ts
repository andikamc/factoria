/**
 * Runtime helpers `r` passed to every compiled template. They do the escaping and the guarded property
 * access; compiled code can reach nothing but the frozen data scope and these helpers.
 */
import { FactoriaError, isFactoriaError } from '@factoria-js/core'
import { escapeHtml as escapeText } from '@factoria-js/support'
import type { InertiaRoot, ViewHelpers, ViewRenderContext } from '@factoria-js/view'

/** HTML that is already safe: `{{ }}` prints it as is. Slots and sections are `SafeString`s. */
export class SafeString {
  readonly value: string
  constructor(value: string) {
    this.value = value
  }
  toString(): string {
    return this.value
  }
}

/** Escapes `& < > " ' \`` (and prints a {@link SafeString} unchanged). `null` and `undefined` print nothing. */
export function escapeHtml(value: unknown): string {
  if (value instanceof SafeString) return value.value
  return escapeText(value)
}

export type RenderFn = (d: Readonly<Record<string, unknown>>, r: TemplateRuntime, s: Map<string, SafeString>, x: ViewRenderContext) => Promise<string>

/** A `@fragment` of a compiled template: the same shape as {@link RenderFn}. */
export type RenderFragmentFn = RenderFn

/** What the runtime needs from the engine to find other templates. */
export interface TemplateLoader {
  load(name: string, kind: 'view' | 'component'): Promise<RenderFn>
}

function scopeOf(...sources: readonly (Readonly<Record<string, unknown>> | undefined)[]): Readonly<Record<string, unknown>> {
  const scope = Object.create(null) as Record<string, unknown>
  for (const source of sources) if (source !== undefined) Object.assign(scope, source)
  return Object.freeze(scope)
}

function blocked(key: string | symbol): boolean {
  return typeof key === 'string' && (key === 'constructor' || key === 'prototype' || key.startsWith('__'))
}

function fail(message: string): FactoriaError {
  return new FactoriaError('FCT_E109', message)
}

export class TemplateRuntime {
  readonly S = SafeString
  readonly #loader: TemplateLoader
  readonly #helpers: ViewHelpers

  constructor(loader: TemplateLoader, helpers: ViewHelpers) {
    this.#loader = loader
    this.#helpers = helpers
  }

  /** `{{ }}` */
  e(value: unknown): string {
    return escapeHtml(value)
  }

  /** `{!! !!}` */
  s(value: unknown): string {
    return value instanceof SafeString ? value.value : value === null || value === undefined ? '' : String(value)
  }

  /** Reads `obj[key]`; refuses the keys that reach the prototype chain, also when computed at run time. */
  p(obj: unknown, key: unknown): unknown {
    const k = typeof key === 'symbol' ? key : String(key)
    if (blocked(k)) throw fail(`Access to "${String(k)}" is not allowed in templates`)
    if (obj === null || obj === undefined) throw fail(`Cannot read "${String(k)}" of ${String(obj)}`)
    return (obj as Record<string | symbol, unknown>)[k]
  }

  /** `obj?.key`: like {@link p}, but `undefined` for a missing `obj`. */
  q(obj: unknown, key: unknown): unknown {
    return obj === null || obj === undefined ? undefined : this.p(obj, key)
  }

  /** `obj.key(...args)` keeping `this`. `flags`: 1 = `?.` before the key, 2 = `?.` before the arguments. */
  async m(obj: unknown, key: unknown, args: readonly unknown[], flags: number): Promise<unknown> {
    if ((obj === null || obj === undefined) && (flags & 1) !== 0) return undefined
    const fn = this.p(obj, key)
    if ((fn === null || fn === undefined) && (flags & 2) !== 0) return undefined
    if (typeof fn !== 'function') throw fail(`"${String(key)}" is not a function`)
    return (await Reflect.apply(fn, obj, args)) as unknown
  }

  /** `fn(...args)` for a function from the data scope. */
  async c(fn: unknown, args: readonly unknown[], label: string, optional: boolean): Promise<unknown> {
    if ((fn === null || fn === undefined) && optional) return undefined
    if (typeof fn !== 'function') throw fail(`"${label}" is not a function`)
    return (await Reflect.apply(fn, undefined, args)) as unknown
  }

  /** The array an `@each` walks. */
  list(value: unknown): readonly unknown[] {
    if (value === null || value === undefined) return []
    if (Array.isArray(value)) return value as unknown[]
    if (typeof value === 'object' && Symbol.iterator in value) return Array.from(value as Iterable<unknown>)
    throw fail('@each needs an array or an iterable')
  }

  /** The `$loop` variable. */
  loop(list: readonly unknown[], index: number, parent: unknown): unknown {
    return Object.freeze(
      Object.assign(Object.create(null) as Record<string, unknown>, {
        index,
        iteration: index + 1,
        first: index === 0,
        last: index === list.length - 1,
        count: list.length,
        remaining: list.length - index - 1,
        parent,
      }),
    )
  }

  /** `@yield`. A section is already HTML; the default is escaped like `{{ }}`. */
  y(sections: ReadonlyMap<string, SafeString>, name: string, fallback: unknown): string {
    const section = sections.get(name)
    return section === undefined ? escapeHtml(fallback) : section.value
  }

  async include(name: unknown, d: Readonly<Record<string, unknown>>, data: unknown, x: ViewRenderContext): Promise<string> {
    if (typeof name !== 'string') throw fail('@include needs the name of a template as a string')
    if (data !== undefined && (typeof data !== 'object' || data === null)) throw fail('@include data must be an object')
    const render = await this.#loader.load(name, 'view')
    return render(scopeOf(d, data as Record<string, unknown> | undefined), this, new Map(), x)
  }

  async component(name: string, props: Readonly<Record<string, unknown>>, slot: SafeString, slots: Readonly<Record<string, SafeString>>, x: ViewRenderContext): Promise<string> {
    const render = await this.#loader.load(name, 'component')
    const named = Object.freeze(Object.assign(Object.create(null) as Record<string, unknown>, slots))
    return render(scopeOf(props, { $slot: slot, $slots: named }), this, new Map(), x)
  }

  /** Renders the layout of a child template with the sections the child collected. */
  async layout(name: string, d: Readonly<Record<string, unknown>>, sections: Map<string, SafeString>, x: ViewRenderContext): Promise<string> {
    const render = await this.#loader.load(name, 'view')
    return render(d, this, sections, x)
  }

  /** `@fragment` rendered on its own: `fragments` is the module's map, `d` the scope of the caller. */
  async fragment(
    fragments: Readonly<Record<string, RenderFragmentFn>>,
    name: string,
    d: Readonly<Record<string, unknown>>,
    data: unknown,
    x: ViewRenderContext,
  ): Promise<string> {
    const render = Object.hasOwn(fragments, name) ? fragments[name] : undefined
    if (render === undefined) throw fail(`Fragment "${name}" is not defined in this template`)
    if (data !== undefined && (typeof data !== 'object' || data === null)) throw fail('@renderFragment data must be an object')
    return render(scopeOf(d, data as Record<string, unknown> | undefined), this, new Map(), x)
  }

  /** `@cspNonce`: the request's CSP nonce, or nothing when the app sends no policy with one. */
  cspNonce(x: ViewRenderContext): string {
    const nonce = x.http?.state['cspNonce']
    return typeof nonce === 'string' ? escapeHtml(nonce) : ''
  }

  /** `@csrf` */
  csrf(x: ViewRenderContext): string {
    const token = this.#helpers.csrfToken
    if (token === undefined) throw fail('@csrf needs @factoria-js/security to be installed')
    if (x.http === undefined) throw fail('@csrf needs the request: render with ctx.view.render()')
    return `<input type="hidden" name="_csrf" value="${escapeHtml(token(x.http))}">`
  }

  /**
   * `@json(expr)`: JSON for a `<script>` element. `<`, `>`, `&`, U+2028 and U+2029 become JS escapes, so the
   * text can never close the element or break a string, and it is printed without HTML escaping.
   */
  j(value: unknown): string {
    let text: string | undefined
    try {
      text = JSON.stringify(value)
    } catch (error) {
      throw fail(`@json cannot serialise the value: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (text === undefined) return 'null'
    return text.replace(/[<>&\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
  }

  /** `@formTrap` */
  formTrap(): string {
    const fields = this.#helpers.formTrap
    if (fields === undefined) throw fail('@formTrap needs the formTrap() plugin from @factoria-js/form-trap')
    return fields()
  }

  /** `@vite(...)` */
  async vite(entries: readonly unknown[], x: ViewRenderContext): Promise<string> {
    const tags = this.#helpers.vite
    if (tags === undefined) throw fail('@vite needs @factoria-js/vite to be installed')
    if (entries.length === 0) throw fail("@vite needs at least one entry, as in @vite('resources/app.ts')")
    return tags(entries.map(String), x)
  }

  /** `@inertia` */
  inertia(d: Readonly<Record<string, unknown>>): string {
    const root = d['$inertia'] as InertiaRoot | undefined
    if (root === undefined) throw fail('@inertia needs the $inertia variable: render this view with @factoria-js/inertia')
    return `<div id="${escapeHtml(root.id ?? 'app')}" data-page="${escapeHtml(JSON.stringify(root.page))}">${root.body ?? ''}</div>`
  }

  /** `@inertiaHead` */
  inertiaHead(d: Readonly<Record<string, unknown>>): string {
    return (d['$inertia'] as InertiaRoot | undefined)?.head ?? ''
  }

  /** Turns an error thrown while rendering into `FCT_E109` naming the file and line. */
  fail(error: unknown, file: string, line: number): Error {
    // Errors that already name a template position (nested includes) or that are not template errors pass through.
    if (isFactoriaError(error) && (error.code !== 'FCT_E109' || typeof error.meta['file'] === 'string')) return error
    const message = error instanceof Error ? error.message : String(error)
    return new FactoriaError('FCT_E109', `${file}:${line}: ${message}`, { meta: { file, line }, cause: error })
  }
}
