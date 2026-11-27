/** Public API of `@factoria/ignition`. */
// Type-only and erased on emit: makes @factoria/http's hook augmentations reachable when this package builds alone.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria/http'
// oxlint-enable unicorn/require-module-specifiers
export { DEFAULT_EDITORS, ignition, ignitionCsp, renderIgnitionPage, scriptJson } from './plugin.ts'
export type { EditorOption, IgnitionOptions } from './plugin.ts'
export { buildIgniteData, isSecretHeader } from './report.ts'
export type { ReportEnvironment } from './report.ts'
