/**
 * Factoria PDF: renders HTML or a URL to PDF with an installed headless Chromium or Chrome.
 *
 * Chrome is driven over `--remote-debugging-pipe`, with no npm dependencies and no shell. HTML input
 * is loaded from a temporary file with network access blocked unless `allowNetwork` is set. URL input
 * requires an `allowedHosts` allowlist. Errors are `FactoriaError` with code `FCT_E159`.
 */
export { renderPdf } from './render.ts'
export type { PdfInput, PdfOptions, PdfPaper } from './render.ts'
export { resolveExecutable } from './args.ts'
export type { ResolveExecutableOptions } from './args.ts'
