import type { Migration, SchemaBuilder } from '@factoria-js/database/contracts'

/** The five tables of `@factoria-js/access`. */
export const ACCESS_TABLES = Object.freeze({
  /** Roles: `id`, `name`, `guard`; unique on (`name`, `guard`). */
  roles: 'access_roles',
  /** Permissions: `id`, `name`, `guard`; unique on (`name`, `guard`). */
  permissions: 'access_permissions',
  /** Which permission a role holds: `role_id`, `permission_id`. */
  rolePermissions: 'access_role_permissions',
  /** Which role a subject holds: `subject_type`, `subject_id`, `role_id`. */
  subjectRoles: 'access_subject_roles',
  /** Which permission a subject holds directly: `subject_type`, `subject_id`, `permission_id`. */
  subjectPermissions: 'access_subject_permissions',
})

const T = ACCESS_TABLES

function define(schema: SchemaBuilder): void {
  schema
    .createTable(T.roles, (t) => {
      t.increments('id')
      t.string('name', 120)
      t.string('guard', 64)
    })
    .createIndex(T.roles, ['name', 'guard'], { unique: true, name: `${T.roles}_name_guard` })
    .createTable(T.permissions, (t) => {
      t.increments('id')
      t.string('name', 120)
      t.string('guard', 64)
    })
    .createIndex(T.permissions, ['name', 'guard'], { unique: true, name: `${T.permissions}_name_guard` })
    .createTable(T.rolePermissions, (t) => {
      t.integer('role_id').references(T.roles, 'id', 'cascade')
      t.integer('permission_id').references(T.permissions, 'id', 'cascade')
    })
    .createIndex(T.rolePermissions, ['role_id', 'permission_id'], { unique: true, name: `${T.rolePermissions}_pair` })
    .createTable(T.subjectRoles, (t) => {
      t.string('subject_type', 64)
      t.string('subject_id', 191)
      t.integer('role_id').references(T.roles, 'id', 'cascade')
    })
    .createIndex(T.subjectRoles, ['subject_type', 'subject_id', 'role_id'], { unique: true, name: `${T.subjectRoles}_triple` })
    .createTable(T.subjectPermissions, (t) => {
      t.string('subject_type', 64)
      t.string('subject_id', 191)
      t.integer('permission_id').references(T.permissions, 'id', 'cascade')
    })
    .createIndex(T.subjectPermissions, ['subject_type', 'subject_id', 'permission_id'], { unique: true, name: `${T.subjectPermissions}_triple` })
}

/** A migration that creates the five access tables: `export default accessMigration()`. */
export function accessMigration(): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      define(schema)
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema.dropTable(T.subjectPermissions).dropTable(T.subjectRoles).dropTable(T.rolePermissions).dropTable(T.permissions).dropTable(T.roles)
    },
  })
}

/**
 * Additive migration that adds `scope` (default `''`, unscoped) to `access_subject_roles` and
 * `access_subject_permissions` and updates their unique indexes to include `scope`.
 * Run this in addition to `accessMigration()` when using scoped grants (`{ scope: 'org:1' }`).
 */
export function accessScopeMigration(): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    transaction: false as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema
        .addColumn(T.subjectRoles, (t) => {
          t.string('scope', 191).default('')
        })
        .createIndex(T.subjectRoles, ['subject_type', 'subject_id', 'role_id', 'scope'], {
          unique: true,
          concurrently: true,
          name: `${T.subjectRoles}_scoped`,
        })
        .dropIndex(T.subjectRoles, `${T.subjectRoles}_triple`)
        .addColumn(T.subjectPermissions, (t) => {
          t.string('scope', 191).default('')
        })
        .createIndex(T.subjectPermissions, ['subject_type', 'subject_id', 'permission_id', 'scope'], {
          unique: true,
          concurrently: true,
          name: `${T.subjectPermissions}_scoped`,
        })
        .dropIndex(T.subjectPermissions, `${T.subjectPermissions}_triple`)
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema
        .dropIndex(T.subjectPermissions, `${T.subjectPermissions}_scoped`)
        .dropColumn(T.subjectPermissions, 'scope')
        .createIndex(T.subjectPermissions, ['subject_type', 'subject_id', 'permission_id'], {
          unique: true,
          concurrently: true,
          name: `${T.subjectPermissions}_triple`,
        })
        .dropIndex(T.subjectRoles, `${T.subjectRoles}_scoped`)
        .dropColumn(T.subjectRoles, 'scope')
        .createIndex(T.subjectRoles, ['subject_type', 'subject_id', 'role_id'], {
          unique: true,
          concurrently: true,
          name: `${T.subjectRoles}_triple`,
        })
    },
  })
}
