import { randomBytes } from 'node:crypto'
import { FactoriaError } from '@factoria-js/core'
import { parseMediaType } from '@factoria-js/support'
import type { CspReportOptions } from './contracts.ts'
import type { Logger } from '@factoria-js/core'

/** Placeholder that `contentSecurityPolicy` may contain; replaced by the request's nonce. */
export const NONCE_PLACEHOLDER = '{nonce}'

/** Largest report body accepted; larger bodies are read no further and answered 204. */
export const CSP_REPORT_MAX_BYTES = 16 * 1024

/** Default report endpoint path. */
export const DEFAULT_CSP_REPORT_PATH = '/_csp-report'

/** Content types a browser sends CSP violation reports with. */
const REPORT_TYPES: readonly string[] = ['application/csp-report', 'application/reports+json']

/** A fresh nonce: 16 random bytes, base64. Unique per request; never reused. */
export function createNonce(): string {
  return randomBytes(16).toString('base64')
}

/** True when the policy asks for a per-request nonce. */
export function wantsNonce(policy: string | false): boolean {
  return policy !== false && policy.includes(NONCE_PLACEHOLDER)
}

/** Substitutes the nonce into the policy. Policies without the placeholder come back unchanged. */
export function applyNonce(policy: string, nonce: string): string {
  return policy.replaceAll(NONCE_PLACEHOLDER, `'nonce-${nonce}'`)
}

/** True when the request body type is one a browser uses for a CSP report. */
export function isCspReportType(contentType: string | null): boolean {
  if (contentType === null) return false
  return REPORT_TYPES.includes(parseMediaType(contentType))
}

/**
 * Pulls the fields a report carries into a flat object. `application/csp-report` wraps them in `csp-report`;
 * `application/reports+json` sends an array of `{ type, body }` entries, of which only `csp-violation` is kept.
 * Unknown shapes give an empty object, so a malformed report never throws.
 */
export function parseCspReport(contentType: string, body: unknown): Readonly<Record<string, unknown>> {
  if (parseMediaType(contentType) === 'application/csp-report') {
    const inner = (body as { 'csp-report'?: unknown } | null)?.['csp-report']
    return typeof inner === 'object' && inner !== null ? (inner as Record<string, unknown>) : {}
  }
  if (Array.isArray(body)) {
    const violation = body.find((entry) => (entry as { type?: unknown } | null)?.type === 'csp-violation') as { body?: unknown } | undefined
    return typeof violation?.body === 'object' && violation.body !== null ? (violation.body as Record<string, unknown>) : {}
  }
  return {}
}

/**
 * The `report-to` and `Reporting-Endpoints` parts a CSP needs to send reports to `path`. `report-uri` is kept for
 * browsers that do not yet read `report-to`.
 */
export function reportingDirectives(path: string): { readonly directives: string; readonly endpoints: string } {
  return { directives: `report-to csp; report-uri ${path}`, endpoints: `csp="${path}"` }
}

/** The default report sink: one warn line with the blocked URI and directive, no other fields. */
export function logCspReport(logger: Logger, report: Readonly<Record<string, unknown>>): void {
  logger.warn(
    {
      blockedUri: typeof report['blocked-uri'] === 'string' ? report['blocked-uri'] : undefined,
      violatedDirective: typeof report['violated-directive'] === 'string' ? report['violated-directive'] : undefined,
    },
    'Content-Security-Policy violation reported',
  )
}

/**
 * Reads a report body up to the cap. Returns `undefined` when the body is larger than the cap, is not valid
 * JSON, or cannot be read. Reading never throws to the caller.
 */
export async function readCspReport(request: Request): Promise<unknown | undefined> {
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > CSP_REPORT_MAX_BYTES) return undefined
  try {
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength > CSP_REPORT_MAX_BYTES) return undefined
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch {
    return undefined
  }
}

/** Validates the `cspReport` option's path. */
export function resolveCspReportPath(options: CspReportOptions | undefined): string {
  const path = options?.path ?? DEFAULT_CSP_REPORT_PATH
  if (!path.startsWith('/') || path.includes('{') || path.includes(' ')) {
    throw new FactoriaError('FCT_E011', `Invalid cspReport.path "${path}": it must be an absolute path without spaces.`)
  }
  return path
}
