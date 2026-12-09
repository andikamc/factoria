/** Types of `@factoria-js/inertia` (Inertia protocol v2). */
import type { HttpContext } from '@factoria-js/core'

/** Scroll metadata of one `scroll()` prop, read by the `<InfiniteScroll>` component. */
export interface ScrollProp {
  /** Query parameter that carries the page number. */
  readonly pageName: string
  /** Page before this one: `null` on the first page, and always `null` for cursor pages. */
  readonly previousPage: string | number | null
  /** Page after this one: `null` on the last page. For cursor pages, the cursor of the next page. */
  readonly nextPage: string | number | null
  /** The current page number: `null` for cursor pages. */
  readonly currentPage: string | number | null
}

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
  /** Whether the client encrypts this page's history state. Present only when it is `true` or a response set it. */
  readonly encryptHistory?: boolean
  /** Asks the client to clear its history state after this response (`render(..., { clearHistory: true })`). */
  readonly clearHistory?: boolean
  /** Props whose new value is appended to the client's copy on partial reloads (`merge()`). */
  readonly mergeProps?: readonly string[]
  /** Props whose new value is prepended to the client's copy on partial reloads (`merge()` with `prepend`). */
  readonly prependProps?: readonly string[]
  /** Props deep-merged into the client's copy on partial reloads (`deepMerge()`). */
  readonly deepMergeProps?: readonly string[]
  /** Paths whose items are matched by a field and replaced instead of duplicated (`matchOn`). */
  readonly matchPropsOn?: readonly string[]
  /** Pagination metadata of the `scroll()` props, by prop name. */
  readonly scrollProps?: Readonly<Record<string, ScrollProp>>
}

/** Result of the server-side rendering hook. */
export interface InertiaSsrResult {
  /** Markup for `<head>` (printed by `@inertiaHead`). */
  readonly head: string
  /** Markup placed inside the root element. */
  readonly body: string
}

/** Options of one `render()` call. */
export interface RenderOptions {
  /** Encrypts this page's history state. Overrides the plugin's `encryptHistory` option, in both directions. */
  readonly encryptHistory?: boolean
  /** Clears the client's history state once this response is rendered. Pass it on the response right after logout. */
  readonly clearHistory?: boolean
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
  /**
   * Encrypts the history state of every page by default. A package default, not a protocol field: it sets the page
   * object's `encryptHistory`, and a `render()` call can override it with `{ encryptHistory }`.
   */
  readonly encryptHistory?: boolean
}

/** Per-request API exposed as `ctx.inertia`. */
export interface InertiaContext {
  /**
   * Responds with the page: HTML on the first visit, JSON for `X-Inertia` requests, 409 on a version mismatch.
   * `options` sets the history flags of this page (see {@link RenderOptions}).
   */
  render(component: string, props?: Readonly<Record<string, unknown>>, options?: RenderOptions): Promise<Response>
  /** Adds a prop to every page rendered during this request. */
  share(key: string, value: unknown): void
  /** Redirect that Inertia clients follow: 303 after PUT/PATCH/DELETE, else 302 (or the given status). */
  redirect(location: string, status?: 301 | 302 | 303 | 307 | 308): Response
  /** Sends the client to an external URL: 409 + `X-Inertia-Location` for Inertia requests, else a plain redirect. */
  location(url: string): Response
}
