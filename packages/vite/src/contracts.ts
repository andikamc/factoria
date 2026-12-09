/** Types of `@factoria-js/vite`. */

export interface ViteOptions {
  /** Directory served as the web root. Default `<rootDir>/public`. */
  readonly publicDir?: string
  /** Build output folder inside `publicDir`, also the URL prefix (`/build/`). Default `build`. */
  readonly buildDir?: string
  /** URL of the Vite dev server, e.g. `http://localhost:5173`. Used when `app.env` is `local`. */
  readonly devServerUrl?: string
  /** File whose content is the dev server URL (written by a Vite plugin while it runs). Default `<publicDir>/hot`. */
  readonly hotFile?: string
  /** Path of the Vite manifest. Default `<publicDir>/<buildDir>/.vite/manifest.json`. */
  readonly manifest?: string
  /**
   * Add `integrity="sha384-…"` and `crossorigin="anonymous"` to production tags, hashed from the built files.
   * Default false. Dev-server tags never get it.
   */
  readonly integrity?: boolean
}

/** One entry of the Vite 5+ manifest (`.vite/manifest.json`). */
export interface ManifestChunk {
  readonly file: string
  readonly src?: string
  readonly isEntry?: boolean
  readonly css?: readonly string[]
  readonly assets?: readonly string[]
  readonly imports?: readonly string[]
  readonly dynamicImports?: readonly string[]
}

export type Manifest = Readonly<Record<string, ManifestChunk>>
