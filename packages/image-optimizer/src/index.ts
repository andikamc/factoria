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
