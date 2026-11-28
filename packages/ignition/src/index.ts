/** Public API of `@factoria-js/ignition`. */
// Type-only and erased on emit: makes @factoria-js/http's hook augmentations reachable when this package builds alone.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export { DEFAULT_EDITORS, ignition, ignitionCsp, renderIgnitionPage, scriptJson } from './plugin.ts'
export type { EditorOption, IgnitionOptions } from './plugin.ts'
export { buildIgniteData, isSecretHeader } from './report.ts'
export type { ReportEnvironment } from './report.ts'
