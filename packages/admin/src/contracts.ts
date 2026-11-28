/**
 * Locked public contracts of `@factoria-js/admin`.
 * Changing an exported type here changes the admin API and needs an ADR.
 */
import type { Policy } from '@factoria-js/auth'
import type { ModelCtor } from '@factoria-js/orm'

/** The five actions every admin route is checked against before it reads or writes. */
export type AdminAction = 'viewAny' | 'view' | 'create' | 'update' | 'delete'

/** HTML input kinds the form generator can emit. */
export type FieldKind = 'text' | 'textarea' | 'checkbox' | 'number' | 'datetime-local' | 'select'

/** Largest page size the list screen accepts. */
export const MAX_PER_PAGE = 100

/** Default page size of the list screen. */
export const DEFAULT_PER_PAGE = 25

/** Optional full-text search, shaped like `searchable(...)` from `@factoria-js/search`. */
export interface AdminSearch {
  /** Returns one page of records whose text matches `text`. */
  search(text: string): { paginate(page: number, perPage: number): Promise<{ readonly data: readonly unknown[]; readonly total: number }> }
}

export interface ResourceOptions {
  /** URL segment under the panel path. Default: the model's table name. */
  readonly name?: string
  /** Heading shown on the screens. Default: `name`. */
  readonly label?: string
  /**
   * Rules for `viewAny`, `view`, `create`, `update` and `delete`. Default `{}`: every action is
   * denied (deny by default). A rule gets the signed-in user and the record (or `undefined`).
   */
  readonly policy?: Policy
  /** Attributes shown in the list and on the show screen. Nothing outside this list is ever rendered (allow list). */
  readonly columns: readonly string[]
  /** Attributes the create and edit forms show and accept. A posted attribute outside this list is dropped. */
  readonly fields: readonly string[]
  /** Attributes the list may be sorted by. A `sort` outside this list is ignored. Default none. */
  readonly sortable?: readonly string[]
  /** Text attributes searched with `LIKE` when `search` is not set. Default none (no search box). */
  readonly searchable?: readonly string[]
  /** Full-text search used instead of `LIKE`. */
  readonly search?: AdminSearch
  /** Page size, capped at {@link MAX_PER_PAGE}. Default {@link DEFAULT_PER_PAGE}. */
  readonly perPage?: number
  /** Allowed values of an enum attribute; makes its form control a select. */
  readonly enums?: Readonly<Record<string, readonly string[]>>
  /** Attributes whose values are never rendered; the form shows a blank password-style input and an empty value is not written. */
  readonly secret?: readonly string[]
}

/** A model registered with `resource(Model, options)`. */
export interface AdminResource {
  readonly model: ModelCtor
  readonly options: ResourceOptions
}

export interface AdminOptions {
  /** Mount path of the panel. Default `/admin`. */
  readonly path?: string
  readonly resources: readonly AdminResource[]
  /** Audit table name. Default `factoria_admin_audit`. */
  readonly auditTable?: string
}

/** One row of the audit log: field names only, never values. */
export interface AuditEntry {
  readonly id: string
  readonly at: string
  readonly userId: string
  readonly resource: string
  readonly recordId: string
  readonly action: 'create' | 'update' | 'delete'
  readonly fields: readonly string[]
}

/** A form field after it was derived from a column. */
export interface FieldSpec {
  readonly name: string
  readonly kind: FieldKind
  readonly required: boolean
  /** True when the column accepts NULL; a blank input then stores NULL, otherwise the column default applies. */
  readonly nullable: boolean
  readonly options?: readonly string[]
  readonly secret: boolean
}

/** Per-field validation messages, shown next to their field. */
export type FieldErrors = Readonly<Record<string, string>>
