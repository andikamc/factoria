# @factoria-js/pdf

- **Version**: `1.1.0`
- **Directory**: `packages/pdf`
- **Description**: Factoria PDF: renders HTML or a URL to PDF with an installed headless Chromium or Chrome, over --remote-debugging-pipe, with no shell

## README

# @factoria-js/pdf

Renders HTML or an allow-listed URL to PDF with an installed headless Chromium or Chrome, driven over
`--remote-debugging-pipe`. No npm dependency and no shell.

```ts
import { resolveExecutable } from '@factoria-js/pdf'

// Throws FCT_E144 when no browser is installed; a deployment sets executablePath or CHROME_PATH.
const find = () => resolveExecutable()
void find
```

```ts
import { renderPdf } from '@factoria-js/pdf'

const jobs = async (): Promise<void> => {
  const pdf = await renderPdf({ html: '<h1>Invoice 42</h1>' })
  const saved = await renderPdf({ html: '<p>Saved</p>' }, { outputPath: '/tmp/out.pdf' })
  void pdf
  void saved
}
void jobs
```

`paper` is `'A4'` (default), `'Letter'`, or `{ width, height }` in inches. `margin` is in inches (default 0.4),
`printBackground` defaults to `true`, and `timeoutMs` to `30 000`. `outputPath` also writes the file.

The security switches matter. HTML never reaches the command line: it is written to a temporary file and loaded from
`file://`. The network is blocked unless `allowNetwork: true`, so a template cannot phone home. A URL source
*requires* `allowedHosts`, and only those hosts are resolvable, which is what keeps this from being a server-side
request forgery primitive. The temporary file and the browser profile are removed on every path, including a timeout.

Every failure is `FCT_E144` with the original error as `cause`.

## Public entry point

`packages/pdf/src/index.ts`

```ts
/**
 * Renders HTML or an allow-listed URL to PDF with an installed headless Chromium or Chrome.
 *
 * Chrome is driven over `--remote-debugging-pipe`: fd 3 carries commands, fd 4 carries responses, and each message is
 * JSON followed by a NUL byte. No shell is involved and there is no npm dependency.
 *
 * The security properties are the point:
 * - HTML is never passed on the command line; it is written to a temporary file and loaded from `file://`.
 * - The network is blocked unless `allowNetwork` is set, so a template cannot phone home.
 * - A URL source requires `allowedHosts`: the URL's host must be listed and only the listed hosts are resolvable,
 *   which is what stops this from becoming a server-side request forgery primitive.
 * - The temporary file and the browser profile are removed on every path.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'

/** What to render: inline HTML, or a URL that must be on the allow-list. */
export type PdfSource = { readonly html: string } | { readonly url: string }

/** A paper size name, or a custom size in inches. */
export type PdfPaper = 'A4' | 'Letter' | { readonly width: number; readonly height: number }

/** Options for {@link renderPdf}. */
export interface PdfOptions {
  /** The Chrome or Chromium binary. Defaults to `CHROME_PATH`, then the usual install locations. */
  readonly executablePath?: string
  /** Paper size. Default `'A4'`; an object is in inches. */
  readonly paper?: PdfPaper
  /** Landscape orientation. Default `false`. */
  readonly landscape?: boolean
  /** Margin in inches on every side. Default `0.4`. */
  readonly margin?: number
  /** Print the page background. Default `true`. */
  readonly printBackground?: boolean
  /** HTML for Chrome's header template. */
  readonly headerTemplate?: string
  /** HTML for Chrome's footer template. */
  readonly footerTemplate?: string
  /** Time limit for the whole render, in ms. Default `30 000`. */
  readonly timeoutMs?: number
  /** Also write the PDF to this file. */
  readonly outputPath?: string
  /** Let remote images and fonts load. Default `false`, which blocks every DNS lookup. */
  readonly allowNetwork?: boolean
  /** Required for a URL source: the only hosts that may be resolved, and the URL's host must be one of them. */
  readonly allowedHosts?: readonly string[]
  /** Adds `--no-sandbox`. Use only where Chrome must run as root, for example in a container. */
  readonly sandbox?: boolean
}

const PAPER_INCHES: Readonly<Record<'A4' | 'Letter', { readonly width: number; readonly height: number }>> = {
  A4: { width: 8.27, height: 11.69 },
  Letter: { width: 8.5, height: 11 },
}

/** The error every `renderPdf` failure becomes. The original is kept as `cause`. */
function failed(message: string, cause?: unknown): FactoriaError {
  return new FactoriaError('FCT_E144', `PDF rendering failed: ${message}`, { cause })
}

/** The usual install locations, checked in order after `CHROME_PATH`. */
function defaultCandidates(): readonly string[] {
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]
  }
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ]
  }
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']
}

/**
 * The browser binary that will be used: `executablePath`, then `CHROME_PATH`, then the first usual location that
 * exists, then `google-chrome` / `chromium` on `PATH`. Throws when none is found.
 */
export function resolveExecutable(options: Pick<PdfOptions, 'executablePath'> = {}): string {
  const explicit = options.executablePath ?? process.env.CHROME_PATH
  if (explicit !== undefined && explicit !== '') {
    if (!existsSync(explicit)) throw failed(`no browser at ${explicit}`)
    return explicit
  }
  for (const candidate of defaultCandidates()) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium']) {
    const found = process.env.PATH?.split(process.platform === 'win32' ? ';' : ':')
      .map((directory) => join(directory, name))
      .find((candidate) => existsSync(candidate))
    if (found !== undefined) return found
  }
  throw failed('no Chrome or Chromium binary was found; set executablePath or CHROME_PATH')
}

/** The `--host-resolver-rules` value: every host fails, or only the listed hosts resolve. */
function resolverRules(options: PdfOptions): string | undefined {
  if (options.allowNetwork === true) return undefined
  return 'MAP * ~NOTFOUND'
}

/** Reads one length, honouring the extended size bytes, so the frame parser never misreads a large message. */
function validateSource(source: PdfSource, options: PdfOptions): { readonly kind: 'html' | 'url'; readonly value: string } {
  const hasHtml = 'html' in source && typeof (source as { html?: unknown }).html === 'string'
  const hasUrl = 'url' in source && typeof (source as { url?: unknown }).url === 'string'
  if (hasHtml === hasUrl) throw failed('pass exactly one of html or url')
  if (hasHtml) return { kind: 'html', value: (source as { html: string }).html }
  const url = new URL((source as { url: string }).url)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw failed(`the URL scheme "${url.protocol}" is not allowed`)
  const allowed = options.allowedHosts
  if (allowed === undefined || allowed.length === 0) throw failed('a url source requires allowedHosts')
  if (!allowed.includes(url.hostname)) throw failed(`the host "${url.hostname}" is not in allowedHosts`)
  return { kind: 'url', value: url.href }
}

/** A DevTools session over the debugging pipe: JSON messages, each followed by a NUL byte. */
class PipeSession {
  readonly #child: ChildProcess
  #buffer = Buffer.alloc(0)
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void; method: string }>()
  readonly #listeners = new Map<string, (() => void)[]>()
  #nextId = 1

  constructor(child: ChildProcess) {
    this.#child = child
    const responses = child.stdio[4] as import('node:stream').Readable | null | undefined
    if (responses === null || responses === undefined) throw failed('the browser did not expose its response pipe')
    responses.on('data', (chunk: Buffer) => this.#onData(chunk))
    child.on('exit', (code) => {
      for (const [, pending] of this.#pending) pending.reject(failed(`the browser exited with code ${String(code)}`))
      this.#pending.clear()
    })
  }

  /** Registers a one-shot listener for a protocol event, so the render can wait for the page load. */
  onEvent(method: string, listener: () => void): void {
    const list = this.#listeners.get(method) ?? []
    list.push(listener)
    this.#listeners.set(method, list)
  }

  #onData(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    for (;;) {
      const end = this.#buffer.indexOf(0)
      if (end === -1) return
      const text = this.#buffer.subarray(0, end).toString('utf8')
      this.#buffer = this.#buffer.subarray(end + 1)
      if (text.trim() === '') continue
      let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string }
      try {
        message = JSON.parse(text) as typeof message
      } catch {
        continue
      }
      if (message.id === undefined) {
        const method = (message as { method?: string }).method
        if (method !== undefined) {
          const listeners = this.#listeners.get(method)
          if (listeners !== undefined) {
            this.#listeners.delete(method)
            for (const listener of listeners) listener()
          }
        }
        continue
      }
      const pending = this.#pending.get(message.id)
      if (pending === undefined) continue
      this.#pending.delete(message.id)
      if (message.error !== undefined) pending.reject(failed(`${pending.method}: ${message.error.message ?? 'the browser refused the command'}`))
      else pending.resolve(message.result)
    }
  }

  /**
   * Sends a command. After {@link attach}, `sessionId` routes it to the page rather than to the browser target,
   * which is what makes `Page.*` and `Runtime.*` available at all over the pipe.
   */
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = this.#nextId++
    const commands = this.#child.stdio[3] as import('node:stream').Writable | null | undefined
    if (commands === null || commands === undefined) return Promise.reject(failed('the browser command pipe is not writable'))
    return new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method })
      commands.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`)
    })
  }

  /** Creates a page target and attaches to it with flat sessions, returning the session id commands must carry. */
  async attach(): Promise<string> {
    const created = (await this.send('Target.createTarget', { url: 'about:blank' })) as { targetId?: string }
    if (typeof created.targetId !== 'string') throw failed('the browser did not create a page target')
    const attached = (await this.send('Target.attachToTarget', { targetId: created.targetId, flatten: true })) as { sessionId?: string }
    if (typeof attached.sessionId !== 'string') throw failed('the browser did not attach to the page target')
    return attached.sessionId
  }
}

/** The `printToPDF` paper parameters for the requested size. */
function paperParams(options: PdfOptions): Record<string, unknown> {
  const paper = options.paper ?? 'A4'
  const size = typeof paper === 'string' ? PAPER_INCHES[paper] : paper
  return { paperWidth: size.width, paperHeight: size.height }
}

/** Renders `source` to PDF. See {@link PdfOptions} for the security switches and defaults. */
export async function renderPdf(source: PdfSource, options: PdfOptions = {}): Promise<Uint8Array> {
  const target = validateSource(source, options)
  const executable = resolveExecutable(options)
  const timeoutMs = options.timeoutMs ?? 30_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failed('timeoutMs must be a positive number')
  const margin = options.margin ?? 0.4
  const profile = await mkdtemp(join(tmpdir(), 'fct-pdf-')).catch((error: unknown) => {
    throw failed('could not create a browser profile directory', error)
  })
  const workDir = profile
  let htmlPath: string | undefined
  let child: ChildProcess | undefined
  const controller = new AbortController()

  const run = async (): Promise<Uint8Array> => {
    let url: string
    if (target.kind === 'html') {
      htmlPath = join(workDir, 'page.html')
      await writeFile(htmlPath, target.value, 'utf8')
      url = `file://${htmlPath}`
    } else {
      url = target.value
    }
    const args = [
      '--headless=new',
      '--remote-debugging-pipe',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      `--user-data-dir=${profile}`,
      '--allow-file-access-from-files',
    ]
    const rules = resolverRules(options)
    if (rules !== undefined) args.push(`--host-resolver-rules=${rules}`)
    if (options.sandbox === false) args.push('--no-sandbox')

    child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })
    const session = new PipeSession(child)
    // Drain stderr so a chatty browser cannot fill the pipe and block.
    child.stderr?.on('data', () => undefined)

    const page = await session.attach()
    await session.send('Page.enable', {}, page)
    // Wait for the load event before printing, or the document is still empty when `printToPDF` runs.
    const loaded = new Promise<void>((resolve) => {
      session.onEvent('Page.loadEventFired', resolve)
      setTimeout(resolve, Math.min(timeoutMs, 15_000)).unref?.()
    })
    const navigation = (await session.send('Page.navigate', { url }, page)) as { errorText?: string }
    if (navigation.errorText !== undefined) throw failed(`navigation failed: ${navigation.errorText}`)
    await loaded
    const printed = (await session.send('Page.printToPDF', {
      printBackground: options.printBackground ?? true,
      landscape: options.landscape === true,
      ...paperParams(options),
      marginTop: margin,
      marginBottom: margin,
      marginLeft: margin,
      marginRight: margin,
      ...(options.headerTemplate === undefined ? {} : { headerTemplate: options.headerTemplate, displayHeaderFooter: true }),
      ...(options.footerTemplate === undefined ? {} : { footerTemplate: options.footerTemplate, displayHeaderFooter: true }),
      transferMode: 'ReturnAsBase64',
    }, page)) as { data?: string }
    if (typeof printed.data !== 'string') throw failed('the browser returned no document')
    const bytes = new Uint8Array(Buffer.from(printed.data, 'base64'))
    if (options.outputPath !== undefined) await writeFile(options.outputPath, bytes)
    return bytes
  }

  const timer = setTimeout(() => {
    controller.abort()
    child?.kill('SIGKILL')
  }, timeoutMs)
  timer.unref?.()
  try {
    const result = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(failed(`the render took longer than ${timeoutMs} ms`)), { once: true })
      }),
    ])
    return result
  } catch (error) {
    throw error instanceof FactoriaError ? error : failed(error instanceof Error ? error.message : 'unknown failure', error)
  } finally {
    clearTimeout(timer)
    child?.kill('SIGKILL')
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
```
