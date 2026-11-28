/** Types of `@factoria-js/inertia` (Inertia protocol v2). */
import type { HttpContext } from '@factoria-js/core'

/** The page object sent to the client: first as `data-page`, later as the JSON body. */
export interface InertiaPage {
  readonly component: string
  readonly props: Readonly<Record<string, unknown>>
  /** Path and query of the request. */
  readonly url: string
  /** Asset version; a client holding another version is told to reload (409). */
  readonly version: string
  /** Props the client fetches right after the first render, by group (`defer()`). */
  readonly deferredProps?: Readonly<Record<string, readonly string[]>>
}

/** Result of the server-side rendering hook. */
export interface InertiaSsrResult {
  /** Markup for `<head>` (printed by `@inertiaHead`). */
  readonly head: string
  /** Markup placed inside the root element. */
  readonly body: string
}

export interface InertiaOptions {
  /** Template of the root view. Default `app`. */
  readonly rootView?: string
  /** View engine that renders the root view. Default `template`. */
  readonly engine?: string
  /** Id of the root element. Default `app`. */
  readonly id?: string
  /** The asset version. Default: a hash of the Vite manifest when `@factoria-js/vite` is installed, else `''`. */
  readonly version?: string | (() => string | Promise<string>)
  /** Props shared with every page, computed per request. */
  readonly share?: (ctx: HttpContext) => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>
  /** Server-side rendering of the first visit. Not called for `X-Inertia` requests. */
  readonly ssr?: (page: InertiaPage) => Promise<InertiaSsrResult>
}

/** Per-request API exposed as `ctx.inertia`. */
export interface InertiaContext {
  /** Responds with the page: HTML on the first visit, JSON for `X-Inertia` requests, 409 on a version mismatch. */
  render(component: string, props?: Readonly<Record<string, unknown>>): Promise<Response>
  /** Adds a prop to every page rendered during this request. */
  share(key: string, value: unknown): void
  /** Redirect that Inertia clients follow: 303 after PUT/PATCH/DELETE, else 302 (or the given status). */
  redirect(location: string, status?: 301 | 302 | 303 | 307 | 308): Response
  /** Sends the client to an external URL: 409 + `X-Inertia-Location` for Inertia requests, else a plain redirect. */
  location(url: string): Response
}
