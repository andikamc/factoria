import type { ImageType, OptimizerName } from './contracts.ts'

/** How one optimizer binary is run: the image type it handles, the exit codes that mean success and its arguments. */
export interface ToolSpec {
  /** The image type this optimizer handles. */
  readonly type: ImageType
  /** Exit codes that count as success. pngquant exits 98 or 99 when it skipped the file (not smaller, or below quality). */
  readonly okCodes: readonly number[]
  /** Builds the argument array. `file` is an absolute path (the temp copy), so it can never be read as an option. */
  readonly args: (file: string) => string[]
}

/** The built-in tools. Each argument array is written here, never built from a string. */
export const TOOLS: Readonly<Record<OptimizerName, ToolSpec>> = {
  jpegoptim: { type: 'jpeg', okCodes: [0], args: (file) => ['--strip-all', '--all-progressive', '-m85', file] },
  pngquant: { type: 'png', okCodes: [0, 98, 99], args: (file) => ['--force', '--skip-if-larger', '--quality=85-100', '--output', file, file] },
  optipng: { type: 'png', okCodes: [0], args: (file) => ['-i0', '-o2', '-quiet', file] },
  svgo: { type: 'svg', okCodes: [0], args: (file) => ['--multipass', '--quiet', file, '-o', file] },
  gifsicle: { type: 'gif', okCodes: [0], args: (file) => ['-b', '-O3', file] },
  cwebp: { type: 'webp', okCodes: [0], args: (file) => ['-m', '6', '-pass', '10', '-mt', '-q', '90', file, '-o', file] },
}

/** Default order of the optimizers. */
export const DEFAULT_ORDER: readonly OptimizerName[] = ['jpegoptim', 'pngquant', 'optipng', 'svgo', 'gifsicle', 'cwebp']

/** File extension of the temp copy, so each tool sees the type it expects. */
export const EXTENSIONS: Readonly<Record<ImageType, string>> = {
  jpeg: '.jpg',
  png: '.png',
  gif: '.gif',
  webp: '.webp',
  svg: '.svg',
}
