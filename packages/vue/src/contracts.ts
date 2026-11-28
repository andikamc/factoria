/** Types of `@factoria-js/vue`. */
import type { Component } from 'vue'

export interface VueEngineOptions {
  /**
   * Page components by name. They are compiled `.vue` files (build the SFCs with Vite) or plain objects
   * with a `render` function written with `h()`.
   */
  readonly components: Readonly<Record<string, Component>>
  /** Vite entry of the browser bundle, e.g. `resources/app.ts`; its tags are added to the page. */
  readonly entry?: string
  /** Id of the element that holds the rendered app. Default `app`. */
  readonly id?: string
  /** Page `<title>`. */
  readonly title?: string
  /** Extra markup for `<head>`; trusted, not escaped. */
  readonly head?: string
}

/** What the browser reads from the state element: the component to hydrate and its props. */
export interface VuePageState {
  readonly component: string
  readonly props: Readonly<Record<string, unknown>>
}

/** Options of the plugin: the engine options. */
export type VueOptions = VueEngineOptions
