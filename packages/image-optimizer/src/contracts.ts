import type { Logger } from '@factoria-js/core'

/**
 * Public types of `@factoria-js/image-optimizer`: shrink image files with the optimizer binaries installed on
 * the machine. Inspired by spatie/image-optimizer (https://github.com/spatie/image-optimizer).
 */

/** Image types recognised from their magic bytes. */
export type ImageType = 'jpeg' | 'png' | 'gif' | 'webp' | 'svg'

/** Optimizer binaries this package can run, by their executable name. */
export type OptimizerName = 'jpegoptim' | 'pngquant' | 'optipng' | 'svgo' | 'gifsicle' | 'cwebp'

/** Builds the argument array of one optimizer for the file it works on. Pass `shell: false` semantics only: it is an array. */
export type OptimizerArgs = (file: string) => string[]

/** Why an image was left as it was. `unsupported`: not a known image. `no-optimizers`: no usable binary. `not-smaller`: no copy was smaller. */
export type OptimizeSkipReason = 'unsupported' | 'no-optimizers' | 'not-smaller'

/** One optimizer that failed. The other optimizers still run. */
export interface OptimizeError {
  /** The optimizer that failed. */
  readonly optimizer: OptimizerName
  /** Why it failed: the exit code with its stderr, a timeout, an output limit or a spawn error. */
  readonly message: string
}

/** What {@link ImageOptimizer.optimize} did with one file. */
export interface OptimizeResult {
  /** Absolute path of the file that was given. */
  readonly path: string
  /** The detected image type, or `undefined` when the bytes are not a supported image. */
  readonly type: ImageType | undefined
  /** Size in bytes before optimizing. */
  readonly before: number
  /** Size in bytes of the file at `path` after the call; equal to `before` unless the file was replaced. */
  readonly after: number
  /** The optimizers that ran and succeeded, in the order they ran. */
  readonly ran: OptimizerName[]
  /** The optimizers that failed. Errors are collected here, never thrown. */
  readonly errors: OptimizeError[]
  /** Set when the file was not replaced. */
  readonly skipped?: OptimizeSkipReason
}

/** Options of one {@link ImageOptimizer.optimize} call. */
export interface OptimizeOptions {
  /** Aborts the run: running optimizers are killed and the promise rejects with `signal.reason`. */
  readonly signal?: AbortSignal
}

/** Options of {@link createImageOptimizer} and of the `imageOptimizer()` plugin. */
export interface ImageOptimizerOptions {
  /** Optimizers to try, in this order. Default: every optimizer, in the order of the README. */
  readonly optimizers?: readonly OptimizerName[]
  /** Replaces the argument array of one optimizer. Receives the absolute path of the temp copy. */
  readonly args?: Partial<Record<OptimizerName, OptimizerArgs>>
  /** Milliseconds one optimizer may run before it is killed. Default `60000`. */
  readonly timeoutMs?: number
  /**
   * Absolute path of an optimizer binary, used as given. A bare name (`jpegoptim`) is looked up on PATH.
   * Without an entry, the optimizer is looked up on PATH by its own name.
   */
  readonly binaries?: Partial<Record<OptimizerName, string>>
  /** Receives a warning for each optimizer that fails. Nothing is logged without it. */
  readonly logger?: Logger
  /**
   * Largest width × height, in pixels, of a raster image that is passed to an optimizer. Read from the header
   * before any binary runs; an image over the limit, or one whose header cannot be read, is refused as `unsupported`.
   * SVG is not rasterized, so it is not checked. Default `100000000` (100 MP). Must be a positive safe integer.
   */
  readonly maxPixels?: number
}

/** An optimizer instance, from {@link createImageOptimizer}. */
export interface ImageOptimizer {
  /**
   * Shrinks the image at `path` when an optimized copy is smaller and replaces the file with it. Invalid input
   * (a path that is not a file, or contains NUL) throws a `TypeError`; an optimizer that fails is collected in
   * `errors`.
   */
  optimize(path: string, options?: OptimizeOptions): Promise<OptimizeResult>
  /** Which optimizer binaries can be run, by name. Looked up once per instance. */
  available(): Promise<Record<OptimizerName, boolean>>
}
