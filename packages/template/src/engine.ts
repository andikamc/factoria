/**
 * The template engine: finds `.tpl.html` files, compiles each to an ES module in the cache dir and
 * loads it with `import()`. In development (`watch`) the source is checked on every render and a
 * changed file is compiled to a new module, so the next render reflects the edit.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import type { ViewEngine, ViewHelpers, ViewRenderContext } from '@factoria-js/view'
import { COMPILER_VERSION, compileTemplate } from './codegen.ts'
import { TemplateRuntime } from './runtime.ts'
import type { RenderFn, TemplateLoader } from './runtime.ts'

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
}

export interface TemplateEngine extends ViewEngine {
  /** Compiles a template without rendering it; returns the generated module source. */
  compile(name: string): Promise<string>
}

interface Entry {
  readonly source: string
  readonly render: RenderFn
}

const NAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/

function notFound(name: string, path: string): FactoriaError {
  return new FactoriaError('FCT_E109', `${path}: template "${name}" was not found.`, { meta: { file: path, line: 0 } })
}

export function createTemplateEngine(options: TemplateEngineOptions): TemplateEngine {
  const viewsDir = resolve(options.viewsDir)
  const cacheDir = resolve(options.cacheDir)
  const componentsDir = options.componentsDir ?? 'components'
  const helpers = options.helpers ?? {}
  const entries = new Map<string, Entry>()
  const pending = new Map<string, Promise<Entry>>()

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
    const module = (await import(pathToFileURL(target).href)) as { default: RenderFn }
    return { source, render: module.default }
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
      entries.set(path, entry)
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

  async function load(name: string, kind: 'view' | 'component'): Promise<RenderFn> {
    if (options.watch !== true) {
      const path = pathOf(name, kind)
      const known = entries.get(path)
      if (known !== undefined) return known.render
    }
    return (await entryFor(name, kind)).render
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
  }
}
