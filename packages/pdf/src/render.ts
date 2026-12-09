import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { FactoriaError } from '@factoria-js/core'
import { buildArgs, normalizeAllowedHosts, resolveExecutable, type NetworkPolicy } from './args.ts'
import { DevToolsPipe } from './pipe.ts'

/** What to print: inline HTML, or an http(s) URL whose host must appear in `allowedHosts`. */
export type PdfInput = { readonly html: string } | { readonly url: string }

/** Paper size: a named preset, or a width and height in inches. */
export type PdfPaper = 'A4' | 'Letter' | { readonly width: number; readonly height: number }

/** Rendering options. Every field is optional. */
export interface PdfOptions {
  /** Chrome or Chromium binary. Defaults to `CHROME_PATH`, then the common install locations. */
  executablePath?: string
  /** Pass `false` to add `--no-sandbox`, needed when running as root in a container. Defaults to `true`. */
  sandbox?: boolean
  /** Let HTML input reach the network, for remote images or fonts. Defaults to `false`. */
  allowNetwork?: boolean
  /** Hosts a `url` input may reach, matched exactly and case-insensitively. Required for `url` input. */
  allowedHosts?: readonly string[]
  /** Time limit for the whole render, in milliseconds. Defaults to 30000. */
  timeoutMs?: number
  /** Paper size. Defaults to `'A4'`. */
  paper?: PdfPaper
  /** Print in landscape orientation. Defaults to `false`. */
  landscape?: boolean
  /** Uniform page margin in inches. Defaults to `0.4`. */
  margin?: number
  /** Print CSS backgrounds. Defaults to `true`. */
  printBackground?: boolean
  /** HTML for the page header. Setting it, or `footerTemplate`, turns on Chrome's header and footer output. */
  headerTemplate?: string
  /** HTML for the page footer. Setting it, or `headerTemplate`, turns on Chrome's header and footer output. */
  footerTemplate?: string
  /** Also write the PDF to this path. The PDF is returned either way. */
  outputPath?: string
}

const PAPERS = {
  A4: { width: 8.27, height: 11.69 },
  Letter: { width: 8.5, height: 11 },
} as const

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MARGIN_INCHES = 0.4

interface ChromeRun {
  readonly executable: string
  readonly args: readonly string[]
  readonly navigateTo: string
  readonly printParams: Record<string, unknown>
  readonly timeoutMs: number
}

function invalid(message: string): FactoriaError {
  return new FactoriaError('FCT_E159', message)
}

function resolvePaper(paper: PdfPaper): { width: number; height: number } {
  const size = typeof paper === 'string' ? PAPERS[paper] : paper
  if (!(size.width > 0) || !Number.isFinite(size.width) || !(size.height > 0) || !Number.isFinite(size.height)) {
    throw invalid('paper width and height must be positive numbers of inches.')
  }
  return { width: size.width, height: size.height }
}

function parseHttpUrl(raw: string): URL {
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    throw invalid('The URL is not valid.')
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw invalid('Only http and https URLs can be rendered.')
  }
  return target
}

/** Records lifecycle `load` events per loader, so a navigation can be awaited by its `loaderId`. */
function trackLoads(pipe: DevToolsPipe, sessionId: string) {
  const loaded = new Set<string>()
  let wake: (() => void) | undefined
  pipe.onEvent(event => {
    if (event.sessionId !== sessionId || event.method !== 'Page.lifecycleEvent') return
    const params = event.params as { name?: string; loaderId?: string }
    if (params.name === 'load' && params.loaderId !== undefined) {
      loaded.add(params.loaderId)
      wake?.()
    }
  })
  return {
    async until(loaderId: string): Promise<void> {
      while (!loaded.has(loaderId)) {
        await new Promise<void>(resolve => {
          wake = resolve
        })
      }
    },
  }
}

async function drive(child: ChildProcess, run: ChromeRun): Promise<Buffer> {
  const write = child.stdio[3]
  const read = child.stdio[4]
  if (!(write instanceof Writable) || !(read instanceof Readable)) {
    throw new Error('The DevTools pipe is unavailable.')
  }
  const pipe = new DevToolsPipe(write, read)
  try {
    const { targetId } = await pipe.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await pipe.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    await pipe.send('Page.enable', {}, sessionId)
    await pipe.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId)
    const loads = trackLoads(pipe, sessionId)
    const navigation = await pipe.send<{ errorText?: string; loaderId?: string }>(
      'Page.navigate',
      { url: run.navigateTo },
      sessionId,
    )
    if (navigation.errorText !== undefined) throw new Error(`Navigation failed: ${navigation.errorText}`)
    if (navigation.loaderId === undefined) throw new Error('Navigation started no document load.')
    await loads.until(navigation.loaderId)
    const { data } = await pipe.send<{ data: string }>('Page.printToPDF', run.printParams, sessionId)
    await pipe.send('Browser.close').catch(() => undefined)
    return Buffer.from(data, 'base64')
  } finally {
    pipe.close()
  }
}

async function printWithChrome(run: ChromeRun): Promise<Buffer> {
  const child = spawn(run.executable, run.args, {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  const exitedEarly = new Promise<never>((_, reject) => {
    child.once('exit', (code, signal) => reject(new Error(`Chrome exited early (${code ?? signal}).`)))
    child.once('error', error => reject(error))
  })
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Rendering exceeded ${run.timeoutMs} ms.`)), run.timeoutMs)
  })
  try {
    return await Promise.race([drive(child, run), deadline, exitedEarly])
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
}

function toRenderError(error: unknown): FactoriaError {
  if (error instanceof FactoriaError) return error
  return new FactoriaError('FCT_E159', 'PDF rendering failed.', { cause: error })
}

/**
 * Renders HTML or an allowed URL to a PDF by driving an installed headless Chrome or Chromium
 * over the DevTools pipe. No npm dependencies are used, and no shell runs.
 *
 * HTML is written to a temporary file and loaded from `file://`, and the network is blocked unless
 * `allowNetwork` is set. A `url` input needs `allowedHosts`, and the browser can only resolve those
 * hosts. Temporary files and the profile directory are removed when the render ends.
 *
 * @param input The HTML or URL to print.
 * @param options Rendering options.
 * @returns The PDF bytes.
 * @throws {FactoriaError} `FCT_E159` for invalid input or options, a missing browser, a navigation
 * failure, a timeout, or a browser crash.
 */
export async function renderPdf(input: PdfInput, options: PdfOptions = {}): Promise<Buffer> {
  const paper = resolvePaper(options.paper ?? 'A4')
  const margin = options.margin ?? DEFAULT_MARGIN_INCHES
  if (!Number.isFinite(margin) || margin < 0) throw invalid('margin must be a non-negative number of inches.')
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw invalid('timeoutMs must be a positive number.')

  let html: string | undefined
  let url: string | undefined
  let network: NetworkPolicy
  if ('url' in input) {
    const allowedHosts = normalizeAllowedHosts(options.allowedHosts)
    const target = parseHttpUrl(input.url)
    if (!allowedHosts.includes(target.hostname)) {
      throw invalid('The URL host is not listed in allowedHosts.')
    }
    url = target.href
    network = { kind: 'allowlist', hosts: allowedHosts }
  } else {
    if (typeof input.html !== 'string') throw invalid('html must be a string.')
    html = input.html
    network = options.allowNetwork === true ? { kind: 'open' } : { kind: 'blocked' }
  }

  const executable = resolveExecutable({ executablePath: options.executablePath })
  const workDir = await mkdtemp(join(tmpdir(), 'factoria-pdf-'))
  try {
    let navigateTo = url
    if (html !== undefined) {
      const htmlPath = join(workDir, 'page.html')
      await writeFile(htmlPath, html, 'utf8')
      navigateTo = pathToFileURL(htmlPath).href
    }
    const pdf = await printWithChrome({
      executable,
      args: buildArgs({ profileDir: join(workDir, 'profile'), sandbox: options.sandbox !== false, network }),
      navigateTo: navigateTo ?? '',
      printParams: {
        landscape: options.landscape === true,
        printBackground: options.printBackground !== false,
        paperWidth: paper.width,
        paperHeight: paper.height,
        marginTop: margin,
        marginBottom: margin,
        marginLeft: margin,
        marginRight: margin,
        displayHeaderFooter: options.headerTemplate !== undefined || options.footerTemplate !== undefined,
        headerTemplate: options.headerTemplate ?? '',
        footerTemplate: options.footerTemplate ?? '',
      },
      timeoutMs,
    })
    if (options.outputPath !== undefined) await writeFile(options.outputPath, pdf)
    return pdf
  } catch (error) {
    throw toRenderError(error)
  } finally {
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
