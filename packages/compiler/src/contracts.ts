/** Public types of `@factoria-js/compiler`: diagnostics, manifests, stats and the project options. */

/** Bump when the emitted output or a cache key changes; it is part of every cache hash. */
export const FACTORIA_COMPILER_VERSION = '2'

/** `error` fails the build; `warning` is reported and the build still succeeds. */
export type DiagnosticSeverity = 'error' | 'warning'

/** One problem found at build time: its stable code, where it is, and an optional source snippet and hint. */
export interface CompilerDiagnostic {
  readonly code: 'FCT_E098' | 'FCT_E109'
  readonly severity: DiagnosticSeverity
  readonly file: string
  readonly line: number
  readonly column: number
  readonly message: string
  readonly snippet?: string
  readonly hint?: string
}

/** One statically extracted route: its method and path, the normalized shape used for conflicts, and where it is declared. */
export interface RouteManifestEntry {
  /** HTTP method in upper case, or `ANY` for a route on every method. */
  readonly method: string
  /** The full path, with the group prefixes joined in. */
  readonly path: string
  /** The path with parameter names replaced by placeholders, used to detect conflicts. */
  readonly normalizedPath: string
  /** The project-relative source file that declares the route. */
  readonly file: string
  /** 1-based line of the method call. */
  readonly line: number
  /** 1-based column of the method call. */
  readonly column: number
  /** The `name` option, when it is a literal. */
  readonly name?: string
  /** The `version` option (group or route), when it is a literal. */
  readonly version?: string | number
}

/** A module recorded in the build manifest: its output file, content hash and the modules it imports. */
export interface ModuleManifestEntry {
  readonly source: string
  readonly output: string
  readonly map?: string
  readonly hash: string
  readonly bytes: number
  readonly imports: readonly string[]
}

/** Same shape as `@factoria-js/template`'s `CompiledViewEntry`. */
export interface ViewManifestEntry {
  readonly name: string
  readonly kind: 'view' | 'component'
  readonly source: string
  readonly file: string
  readonly hash: string
  readonly layout: string | null
  readonly staticOnly: boolean
  readonly fragments: readonly string[]
}

/** The `dist/views/manifest.json` file: every compiled view and component, keyed by name. */
export interface ViewsManifest {
  readonly version: 1
  readonly compilerVersion: string
  readonly generatedAt: string
  readonly views: Readonly<Record<string, ViewManifestEntry>>
  readonly components: Readonly<Record<string, ViewManifestEntry>>
}

/** Counts and timings of one `compileProject` run: what was compiled, what came from the cache, and the output sizes. */
export interface CompileStats {
  readonly totalModules: number
  readonly compiledModules: number
  readonly cachedModules: number
  readonly totalViews: number
  readonly compiledViews: number
  readonly cachedViews: number
  readonly staticViews: number
  readonly foldedExpressions: number
  readonly eliminatedBranches: number
  readonly coalescedTexts: number
  readonly bytesBefore: number
  readonly bytesAfter: number
  readonly durationMs: number
}

/** The `dist/manifest.json` file: the modules, the view summary, the static route graph and the build stats. */
export interface BuildManifest {
  readonly version: 1
  readonly compilerVersion: string
  readonly buildHash: string
  readonly generatedAt: string
  readonly minify: boolean
  readonly sourcemap: boolean
  /** Whether each `.js.map` embeds the original source (`CompileProjectOptions.sourcesContent`). */
  readonly sourcesContent: boolean
  readonly modules: Readonly<Record<string, ModuleManifestEntry>>
  readonly views?: { readonly manifest: string; readonly count: number; readonly staticCount: number }
  /** The static route graph, present when the project declares at least one route. */
  readonly routes?: { readonly count: number; readonly entries: readonly RouteManifestEntry[] }
  readonly stats: CompileStats
}

/** A minifier plugged into `compileProject`, such as the esbuild one `fct build` uses. */
export interface CompilerMinifier {
  /** Name of the minifier. It is part of the cache key, so changing it rebuilds every module. */
  readonly id: string
  /** Minifies one module and returns its code and source map (an empty string when no map is wanted). */
  minify(code: string, sourcefile: string, sourcemap: boolean): Promise<{ readonly code: string; readonly map: string }>
}

/** Options of `compileProject`: where the project is, where the output goes, and the build switches. */
export interface CompileProjectOptions {
  readonly root: string
  readonly outDir: string
  readonly viewsDir?: string
  readonly componentsDir?: string
  readonly compileViews?: boolean
  readonly cache?: boolean
  readonly cacheDir?: string
  readonly minify?: boolean
  readonly sourcemap?: boolean
  /**
   * With `sourcemap`: embed the original TypeScript in each `.js.map` (`sourcesContent`). Default `false`, so the
   * build output carries no original source. `mappings` and `sources` are always written, so stack traces still
   * name the `.ts` file and line. `true` embeds the source.
   */
  readonly sourcesContent?: boolean
  readonly minifier?: CompilerMinifier
  readonly checkImports?: boolean
  readonly concurrency?: number
  readonly skipDirs?: ReadonlySet<string>
}

/** What `compileProject` returns: the output paths, the manifest and every diagnostic (errors and warnings). */
export interface CompileProjectResult {
  readonly outDir: string
  readonly manifestPath: string
  readonly viewsManifestPath?: string
  readonly manifest: BuildManifest
  readonly diagnostics: readonly CompilerDiagnostic[]
}
