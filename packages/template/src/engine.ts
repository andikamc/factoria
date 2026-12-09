/**
 * The template engine: finds `.tpl.html` files, compiles each to an ES module in the cache dir and
 * loads it with `import()`. In development (`watch`) the source is checked on every render and a
 * changed file is compiled to a new module, so the next render reflects the edit.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from '@factoria-js/support/fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import type { ViewEngine, ViewHelpers, ViewRenderContext } from '@factoria-js/view'
import { COMPILER_VERSION, compileTemplate } from './codegen.ts'
import { TemplateRuntime } from './runtime.ts'
import type { RenderFn, RenderFragmentFn, TemplateLoader } from './runtime.ts'

/** File extension of a template: `views/home.tpl.html` is the view `home`. */
export const TEMPLATE_EXTENSION = '.tpl.html'

export interface TemplateEngineOptions {
  /** Absolute directory with the templates. */
  readonly viewsDir: string
  /** Absolute directory for the generated modules (`storage/views`). */
  readonly cacheDir: string
  /** Sub-directory of `viewsDir` with components for `<x-name>`. Default `components`. */
  readonly componentsDir?: string
  /** Recompile when the source changes. Default false; the plugin enables it when `app.env === 'local'`. */
  readonly watch?: boolean
  /** Helpers filled in by other plugins (`vite`, `csrfToken`). Read at render time. */
  readonly helpers?: ViewHelpers
  /** Precompiled `ViewsManifest` (`dist/views/manifest.json`). Ignored in watch mode; a missing file falls back to compiling `viewsDir`. */
  readonly manifestPath?: string
}

/** One view or component in a `ViewsManifest`: its source, the precompiled module file and the layout it extends. */
export interface CompiledViewEntry {
  readonly name: string
  readonly kind: 'view' | 'component'
  readonly source: string
  readonly file: string
  readonly hash: string
  readonly layout: string | null
  readonly staticOnly: boolean
  readonly fragments: readonly string[]
}

/** The precompiled views file (`dist/views/manifest.json`) that `createTemplateEngine` loads instead of compiling `viewsDir`. */
export interface ViewsManifest {
  readonly version: 1
  readonly compilerVersion: string
  readonly generatedAt: string
  readonly views: Readonly<Record<string, CompiledViewEntry>>
  readonly components: Readonly<Record<string, CompiledViewEntry>>
}

export interface TemplateEngine extends ViewEngine {
  /** Compiles a template without rendering it; returns the generated module source. */
  compile(name: string): Promise<string>
  /** Renders one `@fragment` of a template alone, with `data` added to the scope. Throws `FCT_E109` for an unknown fragment. */
  renderFragment(name: string, fragment: string, data?: Record<string, unknown>, ctx?: ViewRenderContext): Promise<string>
}

interface Entry {
  readonly source: string
  readonly cacheFile: string
  readonly render: RenderFn
  readonly fragments: Readonly<Record<string, RenderFragmentFn>>
}

const NAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/

function notFound(name: string, path: string): FactoriaError {
  return new FactoriaError('FCT_E109', `${path}: template "${name}" was not found.`, { meta: { file: path, line: 0 } })
}

/** Creates the engine that compiles `.tpl.html` views into cached ES modules, or loads them from a precompiled manifest. */
export function createTemplateEngine(options: TemplateEngineOptions): TemplateEngine {
  const viewsDir = resolve(options.viewsDir)
  const cacheDir = resolve(options.cacheDir)
  const componentsDir = options.componentsDir ?? 'components'
  const helpers = options.helpers ?? {}
  const entries = new Map<string, Entry>()
  const pending = new Map<string, Promise<Entry>>()
  const manifestPath = options.manifestPath === undefined ? undefined : resolve(options.manifestPath)
  const manifestDir = manifestPath === undefined ? undefined : dirname(manifestPath)
  let manifestLoad: Promise<ViewsManifest | undefined> | undefined

  function pathOf(name: string, kind: 'view' | 'component'): string {
    if (!NAME.test(name)) throw new FactoriaError('FCT_E109', `Invalid template name "${name}": use letters, digits, "-", "_" and "." as separator.`)
    const relative = name.split('.').join(sep)
    const path = kind === 'component' ? join(viewsDir, componentsDir, relative) : join(viewsDir, relative)
    return `${path}${TEMPLATE_EXTENSION}`
  }

  async function compileToModule(source: string, path: string): Promise<Entry> {
    const code = compileTemplate(source, path)
    const hash = createHash('sha256').update(COMPILER_VERSION).update('\0').update(path).update('\0').update(source).digest('hex').slice(0, 32)
    const target = join(cacheDir, `${hash}.mjs`)
    try {
      await stat(target)
    } catch {
      await mkdir(cacheDir, { recursive: true })
      // Write then rename, so a concurrent import never sees a half-written module.
      const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
      await writeFile(temp, code, 'utf8')
      await rename(temp, target)
    }
    const module = (await import(pathToFileURL(target).href)) as { default: RenderFn; fragments: Record<string, RenderFragmentFn> }
    return { source, cacheFile: target, render: module.default, fragments: module.fragments }
  }

  async function entryFor(name: string, kind: 'view' | 'component'): Promise<Entry> {
    const path = pathOf(name, kind)
    let source: string
    try {
      source = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw notFound(name, path)
      throw error
    }
    const known = entries.get(path)
    if (known !== undefined && known.source === source) return known
    const inflight = pending.get(path + '\0' + source)
    if (inflight !== undefined) return inflight
    const job = compileToModule(source, path).then((entry) => {
      const previous = entries.get(path)
      entries.set(path, entry)
      // Each edit compiles a new module; watch mode drops the one it replaces so the cache does not grow.
      if (options.watch === true && previous !== undefined && previous.cacheFile !== entry.cacheFile) {
        void rm(previous.cacheFile, { force: true }).catch(() => undefined)
      }
      return entry
    })
    const key = path + '\0' + source
    pending.set(key, job)
    try {
      return await job
    } finally {
      pending.delete(key)
    }
  }

  /** Reads the precompiled manifest once; `undefined` when there is none (watch mode, no option, or no file). */
  function loadManifest(): Promise<ViewsManifest | undefined> {
    if (options.watch === true || manifestPath === undefined) return Promise.resolve(undefined)
    manifestLoad ??= readManifest(manifestPath)
    return manifestLoad
  }

  async function readManifest(path: string): Promise<ViewsManifest | undefined> {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    let manifest: ViewsManifest
    try {
      manifest = JSON.parse(text) as ViewsManifest
    } catch (error) {
      throw new FactoriaError('FCT_E109', `${path}: the views manifest is not valid JSON.`, { meta: { file: path, line: 0 }, cause: error })
    }
    if (manifest.version !== 1) throw new FactoriaError('FCT_E109', `${path}: unsupported views manifest version ${String(manifest.version)}.`, { meta: { file: path, line: 0 } })
    return manifest
  }

  /** Imports the precompiled module that the manifest names. It never reads `viewsDir` or writes `cacheDir`. */
  async function manifestEntry(name: string, kind: 'view' | 'component', manifest: ViewsManifest, dir: string): Promise<Entry> {
    const path = pathOf(name, kind)
    const table = kind === 'component' ? manifest.components : manifest.views
    if (!Object.hasOwn(table, name)) throw notFound(name, path)
    const record = table[name]!
    const modulePath = resolve(dir, record.file)
    if (!modulePath.startsWith(dir + sep)) throw new FactoriaError('FCT_E109', `${path}: the manifest module "${record.file}" is outside the manifest directory.`, { meta: { file: path, line: 0 } })
    const module = (await import(pathToFileURL(modulePath).href)) as { default: RenderFn; fragments: Record<string, RenderFragmentFn> }
    return { source: record.source, cacheFile: modulePath, render: module.default, fragments: module.fragments }
  }

  async function loadEntry(name: string, kind: 'view' | 'component'): Promise<Entry> {
    if (options.watch !== true) {
      const known = entries.get(pathOf(name, kind))
      if (known !== undefined) return known
    }
    const manifest = await loadManifest()
    if (manifest !== undefined && manifestDir !== undefined) {
      const entry = await manifestEntry(name, kind, manifest, manifestDir)
      entries.set(pathOf(name, kind), entry)
      return entry
    }
    return entryFor(name, kind)
  }

  async function load(name: string, kind: 'view' | 'component'): Promise<RenderFn> {
    return (await loadEntry(name, kind)).render
  }

  const loader: TemplateLoader = { load }
  const runtime = new TemplateRuntime(loader, helpers)

  return {
    async render(name: string, data: Record<string, unknown>, ctx?: ViewRenderContext): Promise<string> {
      const render = await load(name, 'view')
      const scope = Object.assign(Object.create(null) as Record<string, unknown>, data)
      return render(Object.freeze(scope), runtime, new Map(), ctx ?? {})
    },
    async compile(name: string): Promise<string> {
      const path = pathOf(name, 'view')
      return compileTemplate(await readFile(path, 'utf8'), path)
    },
    async renderFragment(name: string, fragment: string, data: Record<string, unknown> = {}, ctx?: ViewRenderContext): Promise<string> {
      const entry = await loadEntry(name, 'view')
      return runtime.fragment(entry.fragments, fragment, Object.freeze(Object.create(null) as Record<string, unknown>), data, ctx ?? {})
    },
  }
}
