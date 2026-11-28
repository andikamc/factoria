/** Public API of `@factoria-js/admin`. */
export type * from './contracts.ts'
export { DEFAULT_PER_PAGE, MAX_PER_PAGE } from './contracts.ts'
export { admin, resource } from './plugin.ts'
export { createAuditLog, DEFAULT_AUDIT_TABLE } from './audit.ts'
export type { AuditLog, AuditRecord } from './audit.ts'
