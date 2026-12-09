# @factoria-js/image-optimizer

- **Version**: `1.2.0`
- **Directory**: `packages/image-optimizer`
- **Description**: Factoria image optimizer: shrinks JPEG, PNG, GIF, WebP and SVG files with the external optimizer binaries installed on the machine, without a shell (inspired by spatie/image-optimizer)

## README

# @factoria-js/image-optimizer

Shrinks image files with the optimizer programs already installed on the machine. Each program is optional: a
missing one is skipped, and the rest still run.

- **JPEG**: `jpegoptim`
- **PNG**: `pngquant`, then `optipng`
- **SVG**: `svgo`
- **GIF**: `gifsicle`
- **WebP**: `cwebp`

No runtime dependencies. The programs run without a shell, so a file name can never run a command.

```ts
import { createImageOptimizer } from '@factoria-js/image-optimizer'

const optimizer = createImageOptimizer()
const result = await optimizer.optimize('/tmp/upload-1234.jpg')

console.log(result.before, result.after, result.ran, result.errors)
```

Call `optimize()` on the temp upload before you store it. This package does not integrate with
`@factoria-js/storage`.

## Installing the optimizers

| Program     | macOS                    | Debian / Ubuntu                 |
| ----------- | ------------------------ | ------------------------------- |
| `jpegoptim` | `brew install jpegoptim` | `apt install jpegoptim`         |
| `pngquant`  | `brew install pngquant`  | `apt install pngquant`          |
| `optipng`   | `brew install optipng`   | `apt install optipng`           |
| `svgo`      | `npm install -g svgo`    | `npm install -g svgo`           |
| `gifsicle`  | `brew install gifsicle`  | `apt install gifsicle`          |
| `cwebp`     | `brew install webp`      | `apt install webp`              |

`avifenc` is not used: its flags differ between releases, so it is left out until they are pinned.

The arguments used are written in `src/tools.ts`. They target `svgo` v3 (`--multipass --quiet <file> -o <file>`).
Check them against your installed version with `svgo --help`.

## Options

| Option       | Default           | Meaning                                                                                                    |
| ------------ | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `optimizers` | all six, in order | Which optimizers to try, and in which order.                                                               |
| `args`       | built-in          | `{ pngquant: (file) => [...] }` replaces the argument array of one optimizer. Receives the temp copy path. |
| `timeoutMs`  | `60000`           | Milliseconds one optimizer may run before it is killed (SIGTERM, then SIGKILL after 1 s).                  |
| `binaries`   | none              | `{ jpegoptim: '/opt/bin/jpegoptim' }` uses that path. A bare name is looked up on PATH instead.            |
| `logger`     | none              | A core `Logger`. Each failing optimizer is logged with `warn`.                                             |
| `maxPixels`  | `100000000`       | Largest width × height (100 MP) of a raster image passed to an optimizer. Read from the header before any program runs; larger or unreadable images are refused as `unsupported`. SVG is not checked. Must be a positive safe integer. |

`optimize(path, { signal })` takes an `AbortSignal`. Aborting kills the running optimizer and rejects with
`signal.reason`.

## Results

`optimize()` returns:

- `type`: `'jpeg' | 'png' | 'gif' | 'webp' | 'svg'`, or `undefined` for anything else.
- `before` and `after`: sizes in bytes. They are equal unless the file was replaced.
- `ran`: the optimizers that succeeded. `errors`: `{ optimizer, message }` for each one that failed.
- `skipped`: `'unsupported'` (not an image), `'no-optimizers'` (no program is installed), or `'not-smaller'`
  (no optimized copy was smaller, so the original is untouched).

Errors are collected, never thrown. The promise rejects only for a `TypeError` (a path that is not a file, or
contains NUL) and for an abort.

`available()` reports which programs were found, as `{ jpegoptim: true, pngquant: false, … }`.

The plugin binds the same service:

```ts
import { imageOptimizer } from '@factoria-js/image-optimizer'

export const plugins = [imageOptimizer({ timeoutMs: 30_000 })]
```

Then `container.make('imageOptimizer')` gives the service.

## Security notes

- Programs run with `spawn` and an argument array, `shell: false`. No command string is ever built.
- The type comes from the file's magic bytes (the first 1 KiB), never from its extension.
- The path is resolved to an absolute path and passed as its own argument. The tools never see the user's name,
  only a temp copy named `image.<ext>`, so a name like `-evil.png` or `$(…)` cannot become an option or a command.
- A path with a NUL byte is refused with a `TypeError`.
- The original is replaced only when the optimized copy is smaller and not empty. The copy is staged next to the
  original and renamed over it, so the original is never left half-written.
- Every run has a timeout. The temp directory is removed in `finally`.
- The `binaries` option is the only way to run a program outside PATH. Without it, a bare name is searched on
  PATH, and relative PATH entries are skipped.

## Known limits

- Only the optimizers listed above are supported. Other formats are `unsupported`.
- The results depend on the installed versions. Lossy settings (`jpegoptim -m85`, `pngquant --quality=85-100`,
  `cwebp -q 90`) change the pixels.
- The original is replaced in place, so pass a copy if you need the source.

## Credit

The idea and the shape of this package are inspired by
[spatie/image-optimizer](https://github.com/spatie/image-optimizer) by [Spatie](https://spatie.be), the
image optimizer for PHP (MIT licence). `@factoria-js/image-optimizer` is a separate implementation written for
Factoria: no code was copied.

## Public entry point

`packages/image-optimizer/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/image-optimizer`: shrinks JPEG, PNG, GIF, WebP and SVG files with the external
 * optimizer binaries installed on the machine, without a shell. Inspired by spatie/image-optimizer
 * (https://github.com/spatie/image-optimizer).
 */
// Type-only and erased on emit: the module augmentation of the container bindings must be reachable.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/core'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { imageOptimizer } from './plugin.ts'
export { createImageOptimizer } from './optimize.ts'
```
