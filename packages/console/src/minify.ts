/**
 * `fct build` minification: each compiled file is transformed on its own by esbuild, never bundled, so the
 * `dist/` layout and file names stay exactly as without it. Minified by default; `--no-minify` keeps the plain output.
 *
 * Safe settings only: no property mangling, no dropping of `console` calls, no unused-code removal across modules,
 * no pure-call annotations. `keepNames` keeps `fn.name` and `constructor.name`. Exported names are never renamed by
 * an ESM transform, and `treeShaking: false` keeps top-level code that runs for its side effects (route or plugin
 * registration). `debugger` statements are removed.
 */
import { FactoriaError } from '@factoria-js/core'

/** The subset of esbuild's API this module uses; a test injects a fake loader through it. */
export interface Esbuild {
  transform(
    code: string,
    options: {
      readonly loader: 'js'
      readonly format: 'esm'
      readonly platform: 'node'
      readonly target: string
      readonly minify: true
      readonly keepNames: true
      readonly legalComments: 'none'
      readonly charset: 'utf8'
      readonly drop: readonly 'debugger'[]
      readonly treeShaking: false
      readonly sourcemap?: boolean | 'external'
      readonly sourcefile?: string
      readonly sourcesContent?: boolean
    },
  ): Promise<{ readonly code: string; readonly map: string }>
}

/** Loads esbuild only when minifying, so `fct` startup does not pay for it. */
export type EsbuildLoader = () => Promise<Esbuild>

/** Loads esbuild from the console's own dependencies. */
export async function loadEsbuild(): Promise<Esbuild> {
  return (await import('esbuild')) as unknown as Esbuild
}

/**
 * Runs the loader; a failure (esbuild missing or broken) is FCT_E098 with the way out. Pass `--no-minify` to build without it.
 */
export async function requireEsbuild(load: EsbuildLoader = loadEsbuild): Promise<Esbuild> {
  try {
    return await load()
  } catch (error) {
    throw new FactoriaError('FCT_E098', 'Minifying needs esbuild, which did not load. Reinstall @factoria-js/console (pnpm install), or pass --no-minify to build without it.', { cause: error })
  }
}

/** The transformed file and its source map (JSON text, empty when maps are off). */
export interface MinifiedFile {
  readonly code: string
  readonly map: string
}

/**
 * Minifies one compiled `.js` file. `sourcefile` is the project-relative `.ts` path; the map points to it, so stack
 * traces name the original file and line. esbuild is asked for the source text too, so `fct build --sources-content`
 * can embed it; the compiler removes it from the map unless that flag is set.
 */
export async function minifyFile(esbuild: Esbuild, code: string, sourcefile: string, sourcemap: boolean): Promise<MinifiedFile> {
  const result = await esbuild.transform(code, {
    loader: 'js',
    format: 'esm',
    platform: 'node',
    target: 'node26',
    minify: true,
    keepNames: true,
    legalComments: 'none',
    charset: 'utf8',
    drop: ['debugger'],
    treeShaking: false,
    ...(sourcemap ? { sourcemap: true, sourcefile, sourcesContent: true } : {}),
  })
  return { code: result.code, map: result.map }
}
