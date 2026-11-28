import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ERROR_CODES, isFactoriaError } from '@factoria-js/core'
import type { ProblemDetails } from '@factoria-js/core'

/** Lines of source shown above and below the failing line. */
const CONTEXT_LINES = 8
/** Stack frames shown; the rest are summarized. */
const MAX_FRAMES = 12
/** Longer source lines (minified bundles) are cut so one line cannot blow up the page. */
const MAX_LINE_LENGTH = 400

export interface StackFrame {
  readonly fn: string | undefined
  readonly file: string
  readonly line: number
  readonly column: number
  /** Frames inside node_modules or `node:` internals. */
  readonly external: boolean
}

/**
 * Parses V8 stack lines `    at fn (file:line:col)` and `    at file:line:col` with plain string
 * operations, so an attacker-controlled message in the first line cannot trigger regex backtracking.
 */
export function parseStack(stack: string | undefined): StackFrame[] {
  if (stack === undefined) return []
  const frames: StackFrame[] = []
  for (const raw of stack.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('at ')) continue
    let rest = line.slice(3)
    let fn: string | undefined
    if (rest.endsWith(')') && rest.includes(' (')) {
      const open = rest.lastIndexOf(' (')
      fn = rest.slice(0, open)
      rest = rest.slice(open + 2, -1)
    }
    const lastColon = rest.lastIndexOf(':')
    const prevColon = lastColon > 0 ? rest.lastIndexOf(':', lastColon - 1) : -1
    if (prevColon <= 0) continue
    const lineNumber = Number(rest.slice(prevColon + 1, lastColon))
    const column = Number(rest.slice(lastColon + 1))
    if (!Number.isInteger(lineNumber) || !Number.isInteger(column)) continue
    const file = rest.slice(0, prevColon)
    frames.push({ fn, file, line: lineNumber, column, external: file.startsWith('node:') || file.includes('/node_modules/') })
  }
  return frames
}

/** Escapes text for HTML element content and double-quoted attributes. */
export function escapeHtml(text: string): string {
  let out = ''
  for (const char of text) {
    if (char === '&') out += '&amp;'
    else if (char === '<') out += '&lt;'
    else if (char === '>') out += '&gt;'
    else if (char === '"') out += '&quot;'
    else if (char === "'") out += '&#39;'
    else out += char
  }
  return out
}

function toPath(file: string): string | undefined {
  if (file.startsWith('file://')) {
    try {
      return fileURLToPath(file)
    } catch {
      return undefined
    }
  }
  return file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file) ? file : undefined
}

interface Excerpt {
  readonly start: number
  readonly lines: readonly string[]
}

/** Source lines around `frame.line`, or undefined when the file cannot be read. */
function excerpt(frame: StackFrame, cache: Map<string, string[] | undefined>): Excerpt | undefined {
  const path = toPath(frame.file)
  if (path === undefined) return undefined
  if (!cache.has(path)) {
    try {
      cache.set(path, readFileSync(path, 'utf8').split('\n'))
    } catch {
      cache.set(path, undefined)
    }
  }
  const all = cache.get(path)
  if (all === undefined) return undefined
  const start = Math.max(1, frame.line - CONTEXT_LINES)
  const end = Math.min(all.length, frame.line + CONTEXT_LINES)
  return { start, lines: all.slice(start - 1, end) }
}

function causes(error: unknown): unknown[] {
  const chain: unknown[] = []
  let current = error instanceof Error ? error.cause : undefined
  while (current !== undefined && chain.length < 5) {
    chain.push(current)
    current = current instanceof Error ? current.cause : undefined
  }
  return chain
}

/** Whether the client asked for HTML first (a browser navigation), not JSON. */
export function prefersHtml(accept: string | null): boolean {
  if (accept === null) return false
  const first = accept.split(',')[0]?.trim().toLowerCase() ?? ''
  return first.startsWith('text/html')
}

const KEYWORDS = new Set(
  'as async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof interface let new null of return static super switch this throw true try type typeof undefined var void while yield'.split(
    ' ',
  ),
)
const SCRIPT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']

function isWordChar(char: string): boolean {
  const code = char.charCodeAt(0)
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || char === '_' || char === '$'
}

/** Escaped source line with strings, comments, keywords and numbers wrapped; a linear scan, no regex. */
function highlight(line: string): string {
  let out = ''
  let index = 0
  while (index < line.length) {
    const char = line[index] as string
    if (char === '/' && line[index + 1] === '/') {
      out += `<i class="t-c">${escapeHtml(line.slice(index))}</i>`
      break
    }
    if (char === '"' || char === "'" || char === '`') {
      let end = index + 1
      while (end < line.length && line[end] !== char) end += line[end] === '\\' ? 2 : 1
      end = Math.min(end + 1, line.length)
      out += `<i class="t-s">${escapeHtml(line.slice(index, end))}</i>`
      index = end
      continue
    }
    if (isWordChar(char)) {
      let end = index + 1
      while (end < line.length && isWordChar(line[end] as string)) end++
      const word = line.slice(index, end)
      const first = word.charCodeAt(0)
      if (KEYWORDS.has(word)) out += `<i class="t-k">${word}</i>`
      else if (first >= 48 && first <= 57) out += `<i class="t-n">${word}</i>`
      else out += word
      index = end
      continue
    }
    out += escapeHtml(char)
    index++
  }
  return out
}

/** Header values that would leak a session or credential in a screenshot of the page. */
function isSecretHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie' || lower.includes('token') || lower.includes('secret') || lower.includes('api-key')
}

/** Short label for a frame file: package-relative inside node_modules, cwd-relative inside the app. */
function shortFile(file: string): string {
  const path = toPath(file) ?? file
  const vendor = path.lastIndexOf('/node_modules/')
  if (vendor !== -1) return path.slice(vendor + '/node_modules/'.length)
  const cwd = `${process.cwd()}/`
  return path.startsWith(cwd) ? path.slice(cwd.length) : path
}

function editorLink(file: string, line: number): string {
  const path = toPath(file)
  if (path === undefined) return ''
  const href = `vscode://file${path.startsWith('/') ? '' : '/'}${encodeURI(path)}:${line}`
  return `<a class="btn" href="${escapeHtml(href)}">Open in editor</a>`
}

function codeBlock(frame: StackFrame, source: Excerpt): string {
  const script = SCRIPT_EXTENSIONS.some((extension) => (toPath(frame.file) ?? frame.file).endsWith(extension))
  const lines = source.lines
    .map((raw, index) => {
      const number = source.start + index
      const text = raw.length > MAX_LINE_LENGTH ? `${raw.slice(0, MAX_LINE_LENGTH)} …` : raw
      return `<span class="${number === frame.line ? 'ln cur' : 'ln'}"><b>${number}</b><span>${script ? highlight(text) : escapeHtml(text)}</span></span>`
    })
    .join('')
  return `<pre class="src">${lines}</pre>`
}

function chip(label: string, value: string, tone = ''): string {
  return `<span class="chip ${tone}"><em>${escapeHtml(label)}</em>${escapeHtml(value)}</span>`
}

const STYLE = `
:root{--bg:#f3f4f6;--card:#fff;--line:#e5e7eb;--text:#111827;--muted:#6b7280;--soft:#f9fafb;--accent:#dc2626;--accent-soft:#fef2f2;--brand:#7c3aed;
--ok:#047857;--ok-bg:#ecfdf5;--ok-line:#a7f3d0;--code:#fafafa;--cur:#fee2e2;--cur-bar:#ef4444;--sel:#ede9fe;--t-k:#7c3aed;--t-s:#047857;--t-c:#9ca3af;--t-n:#c2410c}
@media (prefers-color-scheme:dark){:root{--bg:#0f1117;--card:#171a23;--line:#262b38;--text:#e5e7eb;--muted:#8b93a7;--soft:#1c202b;--accent:#f87171;--accent-soft:#2a1518;
--brand:#a78bfa;--ok:#6ee7b7;--ok-bg:#0f241d;--ok-line:#1f4d3c;--code:#12141b;--cur:#3a1a1f;--cur-bar:#f87171;--sel:#2a2342;--t-k:#c4b5fd;--t-s:#86efac;--t-c:#6b7280;--t-n:#fdba74}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
code,pre,.mono{font:12.5px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
a{color:var(--brand)}.sr{position:absolute;opacity:0;pointer-events:none}
.top{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:12px;padding:10px 28px;background:var(--card);border-bottom:1px solid var(--line)}
.logo{font-weight:700;letter-spacing:-.01em}.logo span{color:var(--brand)}.top .sp{flex:1}
.wrap{max-width:1280px;margin:0 auto;padding:24px 28px 48px;display:grid;gap:20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:0 1px 2px rgba(0,0,0,.04);overflow:hidden}
.card>h2,.card .head{margin:0;padding:14px 20px;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);border-bottom:1px solid var(--line);display:flex;align-items:center;gap:12px}
.card .head .sp{flex:1}.body{padding:16px 20px}
.hero{border-top:4px solid var(--accent)}.hero .body{padding:24px 28px}
.kind{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-bottom:10px}
.kind strong{font-size:13px;padding:3px 10px;border-radius:999px;background:var(--accent-soft);color:var(--accent)}
.msg{margin:0 0 18px;font-size:22px;line-height:1.35;font-weight:600;overflow-wrap:anywhere}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{display:inline-flex;gap:6px;align-items:center;padding:3px 10px;border:1px solid var(--line);border-radius:999px;background:var(--soft);font-size:12px;overflow-wrap:anywhere}
.chip em{font-style:normal;color:var(--muted)}.chip.bad{color:var(--accent);border-color:transparent;background:var(--accent-soft)}
.fix{background:var(--ok-bg);border-color:var(--ok-line)}.fix .head{color:var(--ok);border-color:var(--ok-line)}
.fix h3{margin:0 0 6px;font-size:17px}.fix p{margin:6px 0}.fix code{padding:1px 6px;border-radius:6px;background:var(--card);border:1px solid var(--ok-line)}
.btn{display:inline-block;padding:3px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--text);font-size:12px;text-decoration:none;text-transform:none;letter-spacing:0;font-weight:500}
.btn:hover{border-color:var(--brand);color:var(--brand)}
.toggle{cursor:pointer;text-transform:none;letter-spacing:0;font-weight:500;display:inline-flex;gap:8px;align-items:center}
.toggle i{width:28px;height:16px;border-radius:999px;background:var(--line);position:relative;transition:.15s}
.toggle i:after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#fff;transition:.15s}
#vendor:checked~.wrap .toggle i{background:var(--brand)}#vendor:checked~.wrap .toggle i:after{left:14px}
.trace{display:grid;grid-template-columns:minmax(260px,340px) 1fr;min-height:360px}
.frames{border-right:1px solid var(--line);max-height:640px;overflow:auto}
.frame{display:block;padding:10px 16px;border-bottom:1px solid var(--line);cursor:pointer;border-left:3px solid transparent}
.frame:hover{background:var(--soft)}.frame .fn{display:block;font-weight:600;overflow-wrap:anywhere}
.frame .at{display:block;color:var(--muted);font-size:12px;overflow-wrap:anywhere}.frame.ext .fn{font-weight:400;color:var(--muted)}
.frame .tag{float:right;font-size:11px;padding:0 6px;border-radius:4px;background:var(--sel);color:var(--brand)}
#vendor:not(:checked)~.wrap .frame.ext{display:none}.more{padding:10px 16px;color:var(--muted);font-size:12px}
.pane{display:none;min-width:0}.pane .where{display:flex;gap:12px;align-items:center;padding:12px 18px;border-bottom:1px solid var(--line)}
.pane .where code{flex:1;overflow-wrap:anywhere;color:var(--muted)}.pane .none{padding:18px;color:var(--muted)}
.src{margin:0;padding:10px 0;background:var(--code);overflow:auto}.src .ln{display:block;white-space:pre;padding-right:18px;min-height:1.6em}
.src b{display:inline-block;width:4.5em;padding-right:1em;text-align:right;color:var(--muted);font-weight:400;user-select:none}
.src .cur{background:var(--cur);box-shadow:inset 3px 0 var(--cur-bar)}.src .cur b{color:var(--cur-bar);font-weight:700}
.src i{font-style:normal}.t-k{color:var(--t-k)}.t-s{color:var(--t-s)}.t-c{color:var(--t-c)}.t-n{color:var(--t-n)}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:20px}
table{width:100%;border-collapse:collapse}td{padding:7px 20px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
tr:last-child td{border-bottom:0}td:first-child{width:34%;color:var(--muted);white-space:nowrap}
.causes{margin:0;padding:0;list-style:none}.causes li{padding:10px 20px;border-bottom:1px solid var(--line)}.causes li:last-child{border-bottom:0}
.causes strong{color:var(--accent)}.json{margin:0;padding:16px 20px;background:var(--code);overflow:auto}
.muted{color:var(--muted)}
@media (max-width:900px){.trace,.grid2{grid-template-columns:1fr}.frames{border-right:0;border-bottom:1px solid var(--line);max-height:300px}}`

/**
 * Development error page in the style of Ignition: the error and request at a glance, the
 * `FCT_E*` explanation and fix, a clickable stack where each frame shows its source excerpt,
 * the cause chain, request headers and runtime context. Only rendered when `app.debug` is true
 * and the client prefers HTML; production keeps Problem Details. Frame selection and the vendor
 * toggle are pure CSS (radio/checkbox), so the page runs no script. Every interpolated value is
 * HTML-escaped and the page loads nothing external.
 */
export function renderDevErrorPage(
  error: unknown,
  problem: ProblemDetails,
  request: { readonly method: string; readonly url: string; readonly headers?: Headers },
): string {
  const name = error instanceof Error ? error.name : typeof error
  const message = error instanceof Error ? error.message : String(error)
  const code = isFactoriaError(error) ? error.code : problem.code
  const info = code !== undefined && code in ERROR_CODES ? ERROR_CODES[code as keyof typeof ERROR_CODES] : undefined

  const parsed = parseStack(error instanceof Error ? error.stack : undefined)
  // A template error names the template file and line: show that before the compiled module.
  const meta = isFactoriaError(error) ? error.meta : {}
  const templateFrame: StackFrame | undefined =
    typeof meta['file'] === 'string' && typeof meta['line'] === 'number'
      ? { fn: 'template', file: meta['file'], line: meta['line'], column: 0, external: false }
      : undefined
  const frames = [...(templateFrame === undefined ? [] : [templateFrame]), ...parsed.slice(0, MAX_FRAMES)]
  const firstApp = frames.findIndex((frame) => !frame.external)
  const selected = firstApp === -1 ? 0 : firstApp
  const cache = new Map<string, string[] | undefined>()

  const frameRules = frames
    .map((_frame, index) => `#f${index}:checked~.wrap label[for=f${index}]{background:var(--sel);border-left-color:var(--brand)}#f${index}:checked~.wrap #p${index}{display:block}`)
    .join('')
  const radios = frames.map((_frame, index) => `<input class="sr" type="radio" name="frame" id="f${index}"${index === selected ? ' checked' : ''}>`).join('')
  const frameList = frames
    .map((frame, index) => {
      const tag = frame === templateFrame ? '<span class="tag">view</span>' : frame.external ? '' : '<span class="tag">app</span>'
      return `<label for="f${index}" class="${frame.external ? 'frame ext' : 'frame'}">${tag}<span class="fn mono">${escapeHtml(frame.fn ?? '<anonymous>')}</span><span class="at mono">${escapeHtml(shortFile(frame.file))}:${frame.line}</span></label>`
    })
    .join('')
  const more = parsed.length > MAX_FRAMES ? `<div class="more">… ${parsed.length - MAX_FRAMES} more frames</div>` : ''
  const panes = frames
    .map((frame, index) => {
      const source = excerpt(frame, cache)
      const where = `<div class="where"><code>${escapeHtml(frame.file)}:${frame.line}${frame.column > 0 ? `:${frame.column}` : ''}</code>${editorLink(frame.file, frame.line)}</div>`
      return `<div class="pane" id="p${index}">${where}${source === undefined ? '<div class="none">Source not available for this frame.</div>' : codeBlock(frame, source)}</div>`
    })
    .join('')
  const stackHtml =
    frames.length === 0
      ? `<section class="card"><h2>Stack</h2><div class="body muted">No stack trace available.</div></section>`
      : `<section class="card"><div class="head">Stack trace<span class="sp"></span>${
          frames.some((frame) => frame.external) ? '<label class="toggle" for="vendor"><i></i>Vendor frames</label>' : ''
        }</div><div class="trace"><nav class="frames">${frameList}${more}</nav><div class="panes">${panes}</div></div></section>`

  const explainHtml =
    info === undefined
      ? ''
      : `<section class="card fix"><div class="head">Solution<span class="sp"></span>${
          templateFrame === undefined ? '' : editorLink(templateFrame.file, templateFrame.line)
        }</div><div class="body"><h3>${escapeHtml(String(code))} · ${escapeHtml(info.title)}</h3><p>${escapeHtml(info.description)}</p><p><b>Fix:</b> ${escapeHtml(
          info.fix,
        )}</p><p class="muted">Run <code>fct explain ${escapeHtml(String(code))}</code> for this page in the terminal.</p></div></section>`

  const causeHtml = causes(error)
    .map((cause) => {
      const label = cause instanceof Error ? cause.name : typeof cause
      const text = cause instanceof Error ? cause.message : String(cause)
      return `<li class="mono"><strong>${escapeHtml(label)}</strong>: ${escapeHtml(text)}</li>`
    })
    .join('')

  const headerRows =
    request.headers === undefined
      ? ''
      : [...request.headers]
          .map(([key, value]) => `<tr><td class="mono">${escapeHtml(key)}</td><td class="mono">${isSecretHeader(key) ? '<span class="muted">[redacted]</span>' : escapeHtml(value)}</td></tr>`)
          .join('')
  const requestHtml = `<section class="card"><h2>Request</h2><table><tr><td>Method</td><td class="mono">${escapeHtml(request.method)}</td></tr><tr><td>URL</td><td class="mono">${escapeHtml(
    request.url,
  )}</td></tr><tr><td>Request ID</td><td class="mono">${escapeHtml(String(problem.requestId ?? ''))}</td></tr>${headerRows}</table></section>`
  const contextHtml = `<section class="card"><h2>Context</h2><table><tr><td>Status</td><td class="mono">${problem.status}</td></tr><tr><td>Error code</td><td class="mono">${escapeHtml(
    String(code ?? '—'),
  )}</td></tr><tr><td>Node.js</td><td class="mono">${escapeHtml(process.version)}</td></tr><tr><td>Platform</td><td class="mono">${escapeHtml(
    `${process.platform} ${process.arch}`,
  )}</td></tr><tr><td>PID</td><td class="mono">${process.pid}</td></tr><tr><td>Working directory</td><td class="mono">${escapeHtml(process.cwd())}</td></tr><tr><td>Time</td><td class="mono">${escapeHtml(
    new Date().toISOString(),
  )}</td></tr></table></section>`

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(`${problem.status} ${name}: ${message}`).slice(0, 200)}</title>
<style>${STYLE}${frameRules}</style></head><body>
${radios}<input class="sr" type="checkbox" id="vendor"${firstApp === -1 ? ' checked' : ''}>
<div class="top"><div class="logo">Factoria <span>Debug</span></div><span class="sp"></span>${chip('', `${request.method} ${request.url}`)}${chip('status', String(problem.status), 'bad')}<span class="muted">development only</span></div>
<main class="wrap">
<section class="card hero"><div class="body"><div class="kind"><strong class="mono">${escapeHtml(name)}</strong>${code === undefined ? '' : chip('code', String(code))}</div>
<h1 class="msg">${escapeHtml(message)}</h1>
<div class="chips">${chip('request', `${request.method} ${request.url}`)}${chip('status', String(problem.status), 'bad')}${chip('id', String(problem.requestId ?? ''))}${chip('node', process.version)}</div></div></section>
${explainHtml}${stackHtml}${causeHtml === '' ? '' : `<section class="card"><h2>Caused by</h2><ul class="causes">${causeHtml}</ul></section>`}
<div class="grid2">${requestHtml}${contextHtml}</div>
<section class="card"><h2>Problem Details sent to API clients</h2><pre class="json">${escapeHtml(JSON.stringify(problem, null, 2))}</pre></section>
</main></body></html>`
}
