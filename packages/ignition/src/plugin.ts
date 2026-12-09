import { randomBytes } from 'node:crypto'
import { readFileSync } from '@factoria-js/support/fs'
import { definePlugin, toProblemDetails } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import { escapeHtml } from '@factoria-js/support'
import { prefersHtml, problemResponse } from '@factoria-js/http'
import { hostAllowed } from './host.ts'
import { buildIgniteData } from './report.ts'
import type { ReportEnvironment } from './report.ts'

export interface EditorOption {
  readonly label: string
  /** `%path` and `%line` are replaced with the frame's file and line. */
  readonly url: string
  readonly clipboard?: boolean
}

export interface IgnitionOptions {
  /** Key of `editorOptions` used for "open in editor" links. Default `vscode`. */
  readonly editor?: string
  /** Default `auto` (follows the OS setting). */
  readonly theme?: 'light' | 'dark' | 'auto'
  /** Extra or replaced editors, merged over the built-in list. */
  readonly editorOptions?: Readonly<Record<string, EditorOption>>
  /**
   * Host names besides loopback that may see the page (a LAN IP or dev domain). Exact names; a leading `.`
   * matches a domain and its subdomains. Other Host names get the normal Problem Details (DNS rebinding).
   */
  readonly hosts?: readonly string[]
}

/** Editors offered in the page's settings menu; `IgnitionOptions.editorOptions` adds to or replaces them. */
export const DEFAULT_EDITORS: Readonly<Record<string, EditorOption>> = {
  clipboard: { label: 'Clipboard', url: '%path:%line', clipboard: true },
  vscode: { label: 'VS Code', url: 'vscode://file/%path:%line' },
  'vscode-insiders': { label: 'VS Code Insiders', url: 'vscode-insiders://file/%path:%line' },
  cursor: { label: 'Cursor', url: 'cursor://file/%path:%line' },
  windsurf: { label: 'Windsurf', url: 'windsurf://file/%path:%line' },
  zed: { label: 'Zed', url: 'zed://file/%path:%line' },
  webstorm: { label: 'WebStorm', url: 'webstorm://open?file=%path&line=%line' },
  idea: { label: 'IntelliJ IDEA', url: 'idea://open?file=%path&line=%line' },
  sublime: { label: 'Sublime', url: 'subl://open?url=file://%path&line=%line' },
  nova: { label: 'Nova', url: 'nova://open?path=%path&line=%line' },
}

let assets: { readonly js: string; readonly css: string } | undefined
/** The pinned spatie/ignition build, read once on the first error. */
function loadAssets(): { readonly js: string; readonly css: string } {
  assets ??= {
    // The build labels the runtime version "PHP"; this is Node.
    js: readFileSync(new URL('../assets/ignition.js', import.meta.url), 'utf8').replace('{className:"tracking-wider"},"PHP")', '{className:"tracking-wider"},"Node.js")'),
    css: readFileSync(new URL('../assets/ignition.css', import.meta.url), 'utf8'),
  }
  return assets
}

/** JSON safe inside an inline `<script>`: no `</script>`, `<!--` or line separators can end or alter it. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
}

/** The full Ignition page for `data`, with `nonce` on every inline script. */
export function renderIgnitionPage(data: Record<string, unknown>, nonce: string, title: string, theme: string): string {
  const { js, css } = loadAssets()
  const themeClass = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : 'auto'
  return `<!DOCTYPE html>
<html lang="en" class="${themeClass}">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title).slice(0, 200)}</title>
<script nonce="${nonce}">if (document.documentElement.classList.contains('auto') && window.matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.classList.add('dark');</script>
<style>${css}</style>
</head>
<body class="scrollbar-lg antialiased bg-center bg-dots-darker dark:bg-dots-lighter">
<script nonce="${nonce}">window.data = ${scriptJson(data)};</script>
<noscript><pre>${escapeHtml(title)}</pre></noscript>
<div id="app"></div>
<script nonce="${nonce}">${js}</script>
<script nonce="${nonce}">window.ignite(window.data);</script>
</body>
</html>`
}

/** Scripts only with this response's nonce; no network, frames or plugins. */
export function ignitionCsp(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
}

const ignitionPlugin = definePlugin<IgnitionOptions>({
  name: '@factoria-js/ignition',
  requires: { plugins: ['@factoria-js/http'] },
  boot({ app, config, hooks }) {
    // Development only: production keeps Problem Details, whatever this plugin's options say.
    if (!app.debug) return
    const environment: ReportEnvironment = { env: app.env, debug: app.debug, rootDir: app.rootDir, apiVersion: app.apiVersion }
    const theme = config.theme ?? 'auto'
    const pageConfig = { editor: config.editor ?? 'vscode', theme, editorOptions: { ...DEFAULT_EDITORS, ...config.editorOptions } }
    const errors = new WeakMap<HttpContext, unknown>()

    hooks.on('http:error' as never, ((error: unknown, ctx: HttpContext) => {
      errors.set(ctx, error)
    }) as never)

    // Replaces the kernel's built-in debug page (HTML 5xx for a browser); API clients keep Problem Details.
    hooks.filter('http:response' as never, ((response: Response, ctx: HttpContext) => {
      if (!errors.has(ctx)) return response
      const error = errors.get(ctx)
      errors.delete(ctx)
      if (response.status < 500 || !prefersHtml(ctx.headers.get('accept')) || !(response.headers.get('content-type') ?? '').startsWith('text/html')) return response
      // DNS rebinding: a page on another Host name must not read the source or environment. The kernel's own
      // debug HTML is already built at this point, so the normal Problem Details replace it.
      if (!hostAllowed(ctx, config.hosts)) return problemResponse(toProblemDetails(error, { requestId: ctx.requestId }), { status: response.status })
      const problem = toProblemDetails(error, { requestId: ctx.requestId, debug: true })
      const nonce = randomBytes(16).toString('base64')
      const name = error instanceof Error ? error.name : typeof error
      const message = error instanceof Error ? error.message : String(error)
      const page = renderIgnitionPage(buildIgniteData(error, problem, ctx, environment, pageConfig), nonce, `${problem.status} ${name}: ${message}`, theme)
      return new Response(page, {
        status: response.status,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': ignitionCsp(nonce) },
      })
    }) as never)
  },
})

/**
 * Ignition error page (spatie/ignition's UI, MIT) for development: replaces the built-in debug
 * page when `app.debug` is true and a browser hits a 5xx. Does nothing in production.
 */
export function ignition(options: IgnitionOptions = {}) {
  return ignitionPlugin(options)
}
