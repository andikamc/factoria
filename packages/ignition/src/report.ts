import { readFileSync } from '@factoria-js/support/fs'
import { fileURLToPath } from 'node:url'
import { ERROR_CODES, isFactoriaError } from '@factoria-js/core'
import type { HttpContext, ProblemDetails } from '@factoria-js/core'
import { parseStack } from '@factoria-js/http'
import type { StackFrame } from '@factoria-js/http'

/** Lines of source shown above and below the failing line of each frame. */
const CONTEXT_LINES = 10
/** Frames sent to the page. */
const MAX_FRAMES = 40
/** Longer source lines (minified bundles) are cut so one line cannot blow up the page. */
const MAX_LINE_LENGTH = 300

/** App facts shown in the page's Context section (from `app` in the plugin's `boot`). */
export interface ReportEnvironment {
  readonly env: string
  readonly debug: boolean
  readonly rootDir: string
  readonly apiVersion: string
}

/** The frame shape `window.ignite()` reads (spatie/ignition `resources/js/types.ts`). */
interface IgnitionFrame {
  readonly line_number: number
  readonly method: string
  readonly class: string | null
  readonly code_snippet: Record<number, string>
  readonly file: string
  readonly application_frame: boolean
  readonly arguments: null
}

function toPath(file: string): string {
  if (!file.startsWith('file://')) return file
  try {
    return fileURLToPath(file)
  } catch {
    return file
  }
}

function snippet(file: string, line: number, cache: Map<string, string[] | undefined>): Record<number, string> {
  if (!cache.has(file)) {
    try {
      cache.set(file, file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file) ? readFileSync(file, 'utf8').split('\n') : undefined)
    } catch {
      cache.set(file, undefined)
    }
  }
  const lines = cache.get(file)
  if (lines === undefined) return {}
  const out: Record<number, string> = {}
  const end = Math.min(lines.length, line + CONTEXT_LINES)
  for (let number = Math.max(1, line - CONTEXT_LINES); number <= end; number++) {
    const text = lines[number - 1] ?? ''
    out[number] = text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH)} …` : text
  }
  return out
}

/** `async Object.render` → class `Object`, method `render`; `new Foo` → class `Foo`, method `constructor`. */
function splitFunction(fn: string | undefined): { readonly class: string | null; readonly method: string } {
  let name = (fn ?? '').trim()
  if (name.startsWith('async ')) name = name.slice(6)
  if (name.startsWith('new ')) return { class: name.slice(4), method: 'constructor' }
  if (name === '') return { class: null, method: '<anonymous>' }
  const dot = name.lastIndexOf('.')
  return dot > 0 ? { class: name.slice(0, dot), method: name.slice(dot + 1) } : { class: null, method: name }
}

function toFrame(frame: StackFrame, cache: Map<string, string[] | undefined>): IgnitionFrame {
  const file = toPath(frame.file)
  return { line_number: frame.line, ...splitFunction(frame.fn), code_snippet: snippet(file, frame.line, cache), file, application_frame: !frame.external, arguments: null }
}

/** Header values that would leak a session or credential in a screenshot of the page. */
export function isSecretHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie' || lower === 'set-cookie' || lower.includes('token') || lower.includes('secret') || lower.includes('api-key')
}

function cookieNames(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const name = part.split('=')[0]?.trim() ?? ''
    if (name !== '') out[name] = '[redacted]'
  }
  return out
}

function causes(error: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  let current = error instanceof Error ? error.cause : undefined
  for (let depth = 1; current !== undefined && depth <= 5; depth++) {
    out[`#${depth}`] = current instanceof Error ? `${current.name}: ${current.message}` : String(current)
    current = current instanceof Error ? current.cause : undefined
  }
  return out
}

/**
 * The `window.data` object of spatie/ignition's error page (`IgniteData`), built from a Factoria
 * error. Secrets in headers and cookie values are redacted; share and settings endpoints stay off,
 * so the page makes no network request.
 */
export function buildIgniteData(
  error: unknown,
  problem: ProblemDetails,
  ctx: HttpContext,
  environment: ReportEnvironment,
  config: { readonly editor: string; readonly theme: 'light' | 'dark' | 'auto'; readonly editorOptions: Readonly<Record<string, { readonly label: string; readonly url: string; readonly clipboard?: boolean }>> },
): Record<string, unknown> {
  const name = error instanceof Error ? error.name : typeof error
  const message = error instanceof Error ? error.message : String(error)
  const code = isFactoriaError(error) ? error.code : problem.code
  const info = code !== undefined && code in ERROR_CODES ? ERROR_CODES[code as keyof typeof ERROR_CODES] : undefined
  const cache = new Map<string, string[] | undefined>()

  const frames = parseStack(error instanceof Error ? error.stack : undefined)
    .slice(0, MAX_FRAMES)
    .map((frame) => toFrame(frame, cache))
  // A template error names the template file and line: put it first, above the compiled module.
  const meta = isFactoriaError(error) ? error.meta : {}
  if (typeof meta['file'] === 'string' && typeof meta['line'] === 'number') {
    frames.unshift({ line_number: meta['line'], class: null, method: 'template', code_snippet: snippet(meta['file'], meta['line'], cache), file: meta['file'], application_frame: true, arguments: null })
  }
  // The page reads stacktrace[0] unconditionally.
  if (frames.length === 0) frames.push({ line_number: 0, class: null, method: '<unknown>', code_snippet: {}, file: 'unknown', application_frame: true, arguments: null })

  const headers: Record<string, string> = {}
  for (const [key, value] of ctx.headers) headers[key] = isSecretHeader(key) ? '[redacted]' : value
  const query: Record<string, string> = {}
  for (const [key, value] of ctx.url.searchParams) query[key] = value

  const solutions =
    info === undefined
      ? []
      : [
          {
            class: String(code),
            title: `${String(code)} · ${info.title}`,
            description: `${info.description}\n\n**Fix:** ${info.fix}\n\nRun \`fct explain ${String(code)}\` for this page in the terminal.`,
            links: {},
            is_runnable: false,
            ai_generated: false,
          },
        ]

  const report = {
    notifier: 'Factoria',
    language: 'JavaScript',
    framework_version: environment.apiVersion,
    language_version: process.version,
    exception_class: code === undefined ? name : `${name} (${String(code)})`,
    seen_at: Math.floor(Date.now() / 1000),
    message,
    glows: [],
    solutions: [],
    stacktrace: frames,
    context: {
      request: { url: ctx.url.href, ip: ctx.clientIp ?? null, method: ctx.method, useragent: ctx.headers.get('user-agent') ?? '' },
      request_data: { queryString: query, body: null, files: [] },
      headers,
      cookies: cookieNames(ctx.headers.get('cookie')),
      session: {},
      route: ctx.route === undefined ? null : { route: ctx.route.name ?? null, routeParameters: { ...ctx.params }, controllerAction: `${ctx.route.method} ${ctx.route.pattern}`, middleware: [] },
      env: { app_env: environment.env, app_debug: environment.debug, node_version: process.version, platform: `${process.platform} ${process.arch}`, factoria_api: environment.apiVersion },
      factoria: { error_code: String(code ?? '—'), status: problem.status, request_id: ctx.requestId, pid: process.pid, cwd: process.cwd() },
      ...(Object.keys(causes(error)).length === 0 ? {} : { caused_by: causes(error) }),
      problem_details: { ...problem },
    },
    stage: environment.env,
    message_level: null,
    open_frame_index: null,
    application_path: environment.rootDir,
    application_version: null,
    documentation_links: [],
  }

  return {
    report,
    shareableReport: report,
    config: {
      editor: config.editor,
      theme: config.theme,
      hideSolutions: false,
      remoteSitesPath: '',
      localSitesPath: '',
      enableShareButton: false,
      enableRunnableSolutions: false,
      directorySeparator: process.platform === 'win32' ? '\\' : '/',
      editorOptions: config.editorOptions,
      shareEndpoint: '',
    },
    solutions,
    updateConfigEndpoint: null,
  }
}
