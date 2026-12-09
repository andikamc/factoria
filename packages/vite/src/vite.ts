import { createHash } from 'node:crypto'
import { readFile, stat } from '@factoria-js/support/fs/promises'
import { join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import type { ViewRenderContext } from '@factoria-js/view'
import type { Manifest, ManifestChunk } from './contracts.ts'

export interface ViteRuntimeOptions {
  /** `app.env === 'local'`: the dev server and the manifest file are re-checked on every render. */
  readonly local: boolean
  readonly devServerUrl: string | undefined
  readonly hotFile: string
  readonly manifestFile: string
  /** URL prefix of built files, with both slashes: `/build/`. */
  readonly base: string
  /** Folder the manifest's file names are relative to (`public/build`). Required when `integrity` is on. */
  readonly outDir?: string
  /** Add `integrity` (sha384) and `crossorigin="anonymous"` to production tags. Default false. */
  readonly integrity?: boolean
}

export interface Vite {
  /** `<script>`/`<link>` tags for the given entries (`@vite(...)`). The request's CSP nonce, when set, goes on each tag. */
  tags(entries: readonly string[], ctx?: ViewRenderContext): Promise<string>
  /** Hash of the manifest (the Inertia asset version); `''` in development or before the first build. */
  version(): Promise<string>
}

const ATTRIBUTE_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const attr = (value: string): string => value.replace(/[&<>"']/g, (char) => ATTRIBUTE_ESCAPES[char]!)

const script = (src: string, extra: string): string => `<script type="module" src="${src}"${extra}></script>`
const stylesheet = (href: string, extra: string): string => `<link rel="stylesheet" href="${href}"${extra}>`
const preload = (href: string, extra: string): string => `<link rel="modulepreload" href="${href}"${extra}>`

interface Loaded {
  readonly manifest: Manifest
  readonly version: string
  readonly mtimeMs: number
}

function missingManifest(file: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E110', `Vite manifest not found or unreadable at ${file}. Run "vite build" first.`, cause === undefined ? {} : { cause })
}

function parseManifest(text: string, file: string): Manifest {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new FactoriaError('FCT_E110', `Vite manifest ${file} is not valid JSON.`, { cause: error })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FactoriaError('FCT_E110', `Vite manifest ${file} must be an object of entries.`)
  }
  return value as Manifest
}

/** The `nonce` attribute for the request's CSP nonce (`ctx.state.cspNonce`), or nothing when there is none. */
function nonceAttribute(ctx: ViewRenderContext | undefined): string {
  const nonce = ctx?.http?.state['cspNonce']
  return typeof nonce === 'string' && nonce !== '' ? ` nonce="${attr(nonce)}"` : ''
}

export function createVite(options: ViteRuntimeOptions): Vite {
  let loaded: Loaded | undefined
  /** sha384 attributes per built file, keyed by path and valid for one modification time. */
  const digests = new Map<string, { readonly mtimeMs: number; readonly attributes: string }>()

  async function manifest(): Promise<Loaded> {
    if (loaded !== undefined && !options.local) return loaded
    let mtimeMs: number
    try {
      mtimeMs = (await stat(options.manifestFile)).mtimeMs
    } catch (error) {
      throw missingManifest(options.manifestFile, error)
    }
    if (loaded !== undefined && loaded.mtimeMs === mtimeMs) return loaded
    const text = await readFile(options.manifestFile, 'utf8')
    loaded = { manifest: parseManifest(text, options.manifestFile), version: createHash('sha256').update(text).digest('hex').slice(0, 16), mtimeMs }
    return loaded
  }

  /** `integrity` and `crossorigin` of a built file, or nothing when the option is off. */
  async function integrityAttributes(file: string): Promise<string> {
    if (options.integrity !== true) return ''
    if (options.outDir === undefined) throw new FactoriaError('FCT_E110', 'vite: "integrity" needs the build folder (outDir).')
    const path = join(options.outDir, file)
    let mtimeMs: number
    try {
      mtimeMs = (await stat(path)).mtimeMs
    } catch (error) {
      throw new FactoriaError('FCT_E110', `vite: built file ${path} is missing. Run "vite build" first.`, { cause: error })
    }
    const known = digests.get(path)
    if (known !== undefined && known.mtimeMs === mtimeMs) return known.attributes
    const digest = createHash('sha384').update(await readFile(path)).digest('base64')
    const attributes = ` integrity="sha384-${digest}" crossorigin="anonymous"`
    digests.set(path, { mtimeMs, attributes })
    return attributes
  }

  /** The dev server URL, or `undefined` when assets should come from the build. */
  async function devServer(): Promise<string | undefined> {
    if (!options.local) return undefined
    if (options.devServerUrl !== undefined) return options.devServerUrl.replace(/\/+$/, '')
    try {
      const url = (await readFile(options.hotFile, 'utf8')).trim()
      return url === '' ? undefined : url.replace(/\/+$/, '')
    } catch {
      return undefined
    }
  }

  const url = (file: string): string => attr(`${options.base}${file}`)
  return {
    async tags(entries, ctx) {
      const nonce = nonceAttribute(ctx)
      const dev = await devServer()
      if (dev !== undefined) {
        return [script(`${attr(dev)}/@vite/client`, nonce), ...entries.map((entry) => script(`${attr(dev)}/${attr(entry.replace(/^\/+/, ''))}`, nonce))].join('\n')
      }

      const { manifest: chunks } = await manifest()
      const chunk = (key: string, entry: string): ManifestChunk => {
        if (!Object.hasOwn(chunks, key)) throw new FactoriaError('FCT_E110', `@vite: "${entry}" is not in the Vite manifest ${options.manifestFile}. Check the entry path and run "vite build".`)
        return chunks[key]!
      }

      const styles = new Set<string>()
      const preloads = new Set<string>()
      const scripts = new Set<string>()
      const seen = new Set<string>()
      const visitImports = (key: string, entry: string): void => {
        if (seen.has(key)) return
        seen.add(key)
        const item = chunk(key, entry)
        for (const css of item.css ?? []) styles.add(css)
        for (const imported of item.imports ?? []) {
          const child = chunk(imported, entry)
          preloads.add(child.file)
          visitImports(imported, entry)
        }
      }

      for (const entry of entries) {
        const item = chunk(entry, entry)
        if (item.file.endsWith('.css')) {
          styles.add(item.file)
          continue
        }
        scripts.add(item.file)
        visitImports(entry, entry)
      }
      for (const file of scripts) preloads.delete(file)

      return (
        await Promise.all([
          ...[...styles].map(async (file) => stylesheet(url(file), nonce + (await integrityAttributes(file)))),
          ...[...scripts].map(async (file) => script(url(file), nonce + (await integrityAttributes(file)))),
          ...[...preloads].map(async (file) => preload(url(file), nonce + (await integrityAttributes(file)))),
        ])
      ).join('\n')
    },

    async version() {
      if ((await devServer()) !== undefined) return ''
      try {
        return (await manifest()).version
      } catch {
        return ''
      }
    },
  }
}
