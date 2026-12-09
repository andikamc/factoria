import { copyFile, mkdtemp, open, rename, rm, stat, unlink } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Logger } from '@factoria-js/core'
import type { ImageOptimizer, ImageOptimizerOptions, ImageType, OptimizeOptions, OptimizeResult, OptimizerName } from './contracts.ts'
import { createBinaryResolver } from './binaries.ts'
import { sniffImageType } from './detect.ts'
import { readDimensions } from './dimensions.ts'
import { runBinary } from './run.ts'
import { DEFAULT_ORDER, EXTENSIONS, TOOLS } from './tools.ts'

/** Bytes read from the start of a file: enough for every magic number and the SVG check. */
const HEAD_BYTES = 1024
/**
 * Bytes read for the dimension check. A JPEG puts EXIF/ICC segments before its frame header, often several KB, so
 * the 1 KiB sniff window is too small. 256 KiB covers real files; a frame beyond it is refused as unreadable.
 */
const DIMENSION_BYTES = 256 * 1024
const DEFAULT_TIMEOUT_MS = 60_000
/** Largest raster area (width × height) that reaches an optimizer by default: 100 megapixels. */
const DEFAULT_MAX_PIXELS = 100_000_000
/** Most stderr characters kept from one optimizer run. */
const MAX_STDERR = 64 * 1024

/** Reads the first bytes of a file: type detection needs `HEAD_BYTES`, the dimension check may need more. */
async function readHead(file: string, length = HEAD_BYTES): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

/** Rejects a path the binaries must never see: anything that is not a string, a relative path or one with NUL. */
function checkPath(path: unknown): string {
  if (typeof path !== 'string') throw new TypeError('optimize() expects a file path string')
  if (path.includes('\0')) throw new TypeError('optimize() refuses a file path that contains a NUL byte')
  return resolve(path)
}

/**
 * Replaces `target` with `source` atomically. The copy is made next to `target` (same device, so the final step
 * is one rename, not a cross-device move), then renamed over it; a failure leaves `target` untouched.
 */
async function replaceAtomically(source: string, target: string): Promise<void> {
  const staging = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    await copyFile(source, staging)
    await rename(staging, target)
  } catch (error) {
    await unlink(staging).catch(() => undefined)
    throw error
  }
}

/** Options of one optimizer run, with defaults filled in. */
interface Settings {
  readonly order: readonly OptimizerName[]
  readonly args: ImageOptimizerOptions['args']
  readonly timeoutMs: number
  readonly maxPixels: number
  readonly resolveBinary: ReturnType<typeof createBinaryResolver>
  readonly logger: Logger | undefined
}

/**
 * Runs each tool on the copy in turn. Before every tool the copy is snapshot to `<copy>.prev`; a failed tool may have
 * written garbage, so its snapshot is restored and the next tool starts from the last good state.
 */
async function runOptimizers(copy: string, type: ImageType, settings: Settings, signal: AbortSignal | undefined) {
  const ran: OptimizerName[] = []
  const errors: OptimizeResult['errors'] = []
  const snapshot = `${copy}.prev`
  for (const name of settings.order) {
    const tool = TOOLS[name]
    if (tool.type !== type) continue
    const binary = await settings.resolveBinary(name)
    if (binary === undefined) continue
    const args = settings.args?.[name]?.(copy) ?? tool.args(copy)
    await copyFile(copy, snapshot)
    const outcome = await runBinary(binary, args, {
      timeoutMs: settings.timeoutMs,
      maxBuffer: MAX_STDERR,
      okCodes: tool.okCodes,
      signal,
    })
    if (outcome.ok) {
      ran.push(name)
    } else {
      await copyFile(snapshot, copy)
      errors.push({ optimizer: name, message: outcome.message })
      settings.logger?.warn('image-optimizer: optimizer failed', { optimizer: name, message: outcome.message })
    }
  }
  return { ran, errors }
}

/** Runs the tools of one optimizer instance against a file, returns the result and whether a replace happened. */
async function optimizeFile(path: string, settings: Settings, options: OptimizeOptions): Promise<OptimizeResult> {
  const signal = options.signal
  signal?.throwIfAborted()
  const head = await readHead(path)
  const before = (await stat(path)).size
  const type = sniffImageType(head)
  if (type === undefined) return { path, type, before, after: before, ran: [], errors: [], skipped: 'unsupported' }
  // Checked before any binary runs: a small file can declare a huge canvas that the decoder would allocate.
  if (type !== 'svg') {
    const size = readDimensions(await readHead(path, DIMENSION_BYTES), type)
    // A zero side is not a real image; for JPEG it means the height comes later (DNL), past any check made here.
    if (size === undefined || size.width === 0 || size.height === 0 || size.width * size.height > settings.maxPixels) {
      return { path, type, before, after: before, ran: [], errors: [], skipped: 'unsupported' }
    }
  }

  const candidates = settings.order.filter((name) => TOOLS[name].type === type)
  const installed = await Promise.all(candidates.map(async (name) => (await settings.resolveBinary(name)) !== undefined))
  if (!installed.includes(true)) return { path, type, before, after: before, ran: [], errors: [], skipped: 'no-optimizers' }

  const workDir = await mkdtemp(join(tmpdir(), 'fct-image-'))
  try {
    const copy = join(workDir, `image${EXTENSIONS[type]}`)
    await copyFile(path, copy)
    const { ran, errors } = await runOptimizers(copy, type, settings, signal)
    const optimizedSize = (await stat(copy)).size
    const last = ran.at(-1)
    if (last === undefined || optimizedSize === 0 || optimizedSize >= before) {
      return { path, type, before, after: before, ran, errors, skipped: 'not-smaller' }
    }
    if (sniffImageType(await readHead(copy)) !== type) {
      errors.push({ optimizer: last, message: `output is not a valid ${type} image` })
      return { path, type, before, after: before, ran, errors, skipped: 'not-smaller' }
    }
    await replaceAtomically(copy, path)
    return { path, type, before, after: optimizedSize, ran, errors }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/**
 * Creates an image optimizer. Each optimizer binary is looked up once (on PATH, or at the path given in
 * `binaries`); the file is then optimized on a temp copy and only a smaller copy replaces the original.
 * Throws a `TypeError` for an invalid `timeoutMs`.
 */
export function createImageOptimizer(options: ImageOptimizerOptions = {}): ImageOptimizer {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be a positive number of milliseconds')
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS
  if (!Number.isSafeInteger(maxPixels) || maxPixels <= 0) throw new TypeError('maxPixels must be a positive safe integer')
  const settings: Settings = {
    order: options.optimizers ?? DEFAULT_ORDER,
    args: options.args,
    timeoutMs,
    maxPixels,
    resolveBinary: createBinaryResolver(options.binaries ?? {}),
    logger: options.logger,
  }
  return {
    async optimize(path, optimizeOptions = {}) {
      const absolute = checkPath(path)
      const info = await stat(absolute)
      if (!info.isFile()) throw new TypeError('optimize() expects a path to a regular file')
      return optimizeFile(absolute, settings, optimizeOptions)
    },
    async available() {
      const entries = await Promise.all(
        DEFAULT_ORDER.map(async (name) => [name, (await settings.resolveBinary(name)) !== undefined] as const),
      )
      return Object.fromEntries(entries) as Record<OptimizerName, boolean>
    },
  }
}
