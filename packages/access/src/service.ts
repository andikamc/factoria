import type { AuthUser } from '@factoria-js/auth'
import { FactoriaError } from '@factoria-js/core'
import type { Database, DbValue } from '@factoria-js/database/contracts'
import type { AccessGrants, AccessOptions, AccessPermission, AccessRecord, AccessRole, AccessScope, AccessService, Subject } from './contracts.ts'
import { ACCESS_TABLES as T } from './migration.ts'
import { guardName, nameList, permissionName, roleName, scopeName, subjectKey, validateOptions } from './validate.ts'

type Reader = Pick<Database, 'from'>
type Key = ReturnType<typeof subjectKey>
type Values = Readonly<Record<string, DbValue>>
type Row = Readonly<Record<string, DbValue>>

const toRecord = (row: Row): AccessRecord => ({ id: Number(row.id), name: String(row.name), guard: String(row.guard) })

const missing = (kind: 'Role' | 'Permission', name: string, guard: string): FactoriaError =>
  new FactoriaError('FCT_E073', `${kind} "${name}" does not exist for guard "${guard}".`, { meta: { kind, name, guard } })

function matching(q: Reader, table: string, values: Values) {
  let builder = q.from(table)
  for (const [column, value] of Object.entries(values)) builder = builder.where(column, value)
  return builder
}

async function exists(q: Reader, table: string, values: Values): Promise<boolean> {
  return (await matching(q, table, values).first()) !== undefined
}

/** Inserts the row unless it is there; a concurrent insert of the same row counts as done. */
async function link(q: Reader, table: string, values: Values): Promise<void> {
  if (await exists(q, table, values)) return
  try {
    await q.from(table).insert(values)
  } catch (error) {
    if (!(await exists(q, table, values))) throw error
  }
}

async function unlink(q: Reader, table: string, values: Values): Promise<boolean> {
  return (await matching(q, table, values).delete()) > 0
}

async function findRecord(q: Reader, table: string, name: string, guard: string): Promise<AccessRecord | undefined> {
  const row = await q.from(table).where('name', name).where('guard', guard).first()
  return row === undefined ? undefined : toRecord(row)
}

async function ensureRecord(q: Reader, table: string, kind: 'Role' | 'Permission', name: string, guard: string): Promise<AccessRecord> {
  const found = await findRecord(q, table, name, guard)
  if (found !== undefined) return found
  try {
    await q.from(table).insert({ name, guard })
  } catch (error) {
    // Another process may have created it between the lookup and the insert.
    const raced = await findRecord(q, table, name, guard)
    if (raced === undefined) throw error
    return raced
  }
  const created = await findRecord(q, table, name, guard)
  if (created === undefined) throw missing(kind, name, guard)
  return created
}

/** Ids of existing records, in the order of `names`. A name that does not exist under `guard` is FCT_E073. */
async function idsOf(q: Reader, table: string, kind: 'Role' | 'Permission', names: readonly string[], guard: string): Promise<readonly number[]> {
  if (names.length === 0) return []
  const rows = await q.from(table).where('guard', guard).whereIn('name', names).get()
  const byName = new Map(rows.map((row) => [String(row.name), Number(row.id)]))
  return names.map((name) => {
    const id = byName.get(name)
    if (id === undefined) throw missing(kind, name, guard)
    return id
  })
}

const applyScopeFilter = (builder: ReturnType<Reader['from']>, column: string, scopeValue: string | undefined, scoped: boolean) => {
  if (!scoped) return builder
  return scopeValue === undefined ? builder.where(column, '') : builder.whereIn(column, ['', scopeValue])
}

async function roleNames(q: Reader, key: Key, guard: string, scopeValue: string | undefined, scoped: boolean): Promise<readonly string[]> {
  let builder = q
    .from(T.subjectRoles)
    .join(T.roles, `${T.subjectRoles}.role_id`, '=', `${T.roles}.id`)
    .where(`${T.subjectRoles}.subject_type`, key.subject_type)
    .where(`${T.subjectRoles}.subject_id`, key.subject_id)
    .where(`${T.roles}.guard`, guard)
  builder = applyScopeFilter(builder, `${T.subjectRoles}.scope`, scopeValue, scoped)
  const rows = await builder.select(`${T.roles}.name`).get()
  return rows.map((row) => String(row.name))
}

async function directPermissionNames(q: Reader, key: Key, guard: string, scopeValue: string | undefined, scoped: boolean): Promise<readonly string[]> {
  let builder = q
    .from(T.subjectPermissions)
    .join(T.permissions, `${T.subjectPermissions}.permission_id`, '=', `${T.permissions}.id`)
    .where(`${T.subjectPermissions}.subject_type`, key.subject_type)
    .where(`${T.subjectPermissions}.subject_id`, key.subject_id)
    .where(`${T.permissions}.guard`, guard)
  builder = applyScopeFilter(builder, `${T.subjectPermissions}.scope`, scopeValue, scoped)
  const rows = await builder.select(`${T.permissions}.name`).get()
  return rows.map((row) => String(row.name))
}

/** Permissions the subject's roles hold. Role and permission must both belong to `guard`. */
async function rolePermissionNames(q: Reader, key: Key, guard: string, scopeValue: string | undefined, scoped: boolean): Promise<readonly string[]> {
  let builder = q
    .from(T.subjectRoles)
    .join(T.roles, `${T.subjectRoles}.role_id`, '=', `${T.roles}.id`)
    .join(T.rolePermissions, `${T.roles}.id`, '=', `${T.rolePermissions}.role_id`)
    .join(T.permissions, `${T.rolePermissions}.permission_id`, '=', `${T.permissions}.id`)
    .where(`${T.subjectRoles}.subject_type`, key.subject_type)
    .where(`${T.subjectRoles}.subject_id`, key.subject_id)
    .where(`${T.roles}.guard`, guard)
    .where(`${T.permissions}.guard`, guard)
  builder = applyScopeFilter(builder, `${T.subjectRoles}.scope`, scopeValue, scoped)
  const rows = await builder.select(`${T.permissions}.name`).get()
  return rows.map((row) => String(row.name))
}

const unique = (names: readonly string[]): readonly string[] => [...new Set(names)].toSorted()

/** The subject of an auth user: `{ type, id: user.id }`. `type` defaults to `user`. */
export function subjectOf(user: AuthUser, type = 'user'): Subject {
  return { type, id: user.id }
}

const scopeOf = (scope?: AccessScope): string | undefined => (scope?.scope === undefined ? undefined : scopeName(scope.scope))

/**
 * The access service over a database connection. The plugin calls this with `() => container.make('db')`;
 * call it yourself to use the service without the plugin (tests, scripts). Bad options throw FCT_E024.
 */
export function createAccess(database: () => Database, options: AccessOptions = {}): AccessService {
  const settings = validateOptions(options)
  const guardOf = (scope?: AccessScope): string => (scope?.guard === undefined ? settings.guard : guardName(scope.guard))

  let scopeSupported: boolean | undefined
  const hasScopeColumn = async (): Promise<boolean> => {
    if (scopeSupported === true) return true
    const db = database()
    const [roleCols, permCols] = await Promise.all([db.schema.columns(T.subjectRoles).catch(() => undefined), db.schema.columns(T.subjectPermissions).catch(() => undefined)])
    const has = Boolean(roleCols?.some((column) => column.name === 'scope') && permCols?.some((column) => column.name === 'scope'))
    if (has) scopeSupported = true
    return has
  }
  const requireScopeColumn = async (): Promise<void> => {
    if (!(await hasScopeColumn())) {
      throw new FactoriaError('FCT_E075', 'Scoped access grants require running accessScopeMigration() first.')
    }
  }

  const permissionsOf = async (subject: Subject, scope?: AccessScope): Promise<readonly string[]> => {
    const key = subjectKey(subject)
    const guard = guardOf(scope)
    const scopeValue = scopeOf(scope)
    const db = database()
    const scoped = await hasScopeColumn()
    const [direct, viaRoles] = await Promise.all([directPermissionNames(db, key, guard, scopeValue, scoped), rolePermissionNames(db, key, guard, scopeValue, scoped)])
    return unique([...direct, ...viaRoles])
  }

  const rolesOf = async (subject: Subject, scope?: AccessScope): Promise<readonly string[]> => {
    const key = subjectKey(subject)
    const guard = guardOf(scope)
    const scopeValue = scopeOf(scope)
    const scoped = await hasScopeColumn()
    return unique(await roleNames(database(), key, guard, scopeValue, scoped))
  }

  return {
    guard: settings.guard,
    subject: (user) => subjectOf(user, settings.subjectType),

    // async, so a bad name is a rejected promise like every other failure of the service.
    async createRole(name, scope): Promise<AccessRole> {
      scopeOf(scope)
      return ensureRecord(database(), T.roles, 'Role', roleName(name), guardOf(scope))
    },
    async createPermission(name, scope): Promise<AccessPermission> {
      scopeOf(scope)
      return ensureRecord(database(), T.permissions, 'Permission', permissionName(name), guardOf(scope))
    },

    async givePermissionToRole(role, permissions, scope) {
      scopeOf(scope)
      const name = roleName(role)
      const names = nameList(permissions, permissionName, 'permissions')
      const guard = guardOf(scope)
      await database().transaction(async (trx) => {
        const [roleId] = await idsOf(trx, T.roles, 'Role', [name], guard)
        for (const permissionId of await idsOf(trx, T.permissions, 'Permission', names, guard)) {
          await link(trx, T.rolePermissions, { role_id: roleId as number, permission_id: permissionId })
        }
      })
    },

    async revokePermissionFromRole(role, permission, scope) {
      scopeOf(scope)
      const guard = guardOf(scope)
      const db = database()
      const roleRecord = await findRecord(db, T.roles, roleName(role), guard)
      const permissionRecord = await findRecord(db, T.permissions, permissionName(permission), guard)
      if (roleRecord === undefined || permissionRecord === undefined) return false
      return unlink(db, T.rolePermissions, { role_id: roleRecord.id, permission_id: permissionRecord.id })
    },

    async assignRole(subject, roles, scope) {
      const key = subjectKey(subject)
      const names = nameList(roles, roleName, 'roles')
      const guard = guardOf(scope)
      const scopeValue = scopeOf(scope)
      const scoped = await hasScopeColumn()
      if (scopeValue !== undefined && !scoped) await requireScopeColumn()
      const base = scoped ? { ...key, scope: scopeValue ?? '' } : key
      await database().transaction(async (trx) => {
        for (const roleId of await idsOf(trx, T.roles, 'Role', names, guard)) await link(trx, T.subjectRoles, { ...base, role_id: roleId })
      })
    },

    async removeRole(subject, role, scope) {
      const key = subjectKey(subject)
      const guard = guardOf(scope)
      const scopeValue = scopeOf(scope)
      const name = roleName(role)
      const scoped = await hasScopeColumn()
      if (scopeValue !== undefined && !scoped) return false
      const db = database()
      const record = await findRecord(db, T.roles, name, guard)
      const base = scoped ? { ...key, scope: scopeValue ?? '' } : key
      return record === undefined ? false : unlink(db, T.subjectRoles, { ...base, role_id: record.id })
    },

    async syncRoles(subject, roles, scope) {
      const key = subjectKey(subject)
      const names = roles.length === 0 ? [] : nameList(roles, roleName, 'roles')
      const guard = guardOf(scope)
      const scopeValue = scopeOf(scope)
      const scoped = await hasScopeColumn()
      if (scopeValue !== undefined && !scoped) await requireScopeColumn()
      const base = scoped ? { ...key, scope: scopeValue ?? '' } : key
      await database().transaction(async (trx) => {
        const wanted = await idsOf(trx, T.roles, 'Role', names, guard)
        const inGuard = (await trx.from(T.roles).where('guard', guard).get()).map((row) => Number(row.id))
        const held =
          inGuard.length === 0
            ? []
            : (await matching(trx, T.subjectRoles, base).whereIn('role_id', inGuard).get()).map((row) => Number(row.role_id))
        const stale = held.filter((id) => !wanted.includes(id))
        if (stale.length > 0) await matching(trx, T.subjectRoles, base).whereIn('role_id', stale).delete()
        for (const roleId of wanted) await link(trx, T.subjectRoles, { ...base, role_id: roleId })
      })
    },

    async givePermissionTo(subject, permissions, scope) {
      const key = subjectKey(subject)
      const names = nameList(permissions, permissionName, 'permissions')
      const guard = guardOf(scope)
      const scopeValue = scopeOf(scope)
      const scoped = await hasScopeColumn()
      if (scopeValue !== undefined && !scoped) await requireScopeColumn()
      const base = scoped ? { ...key, scope: scopeValue ?? '' } : key
      await database().transaction(async (trx) => {
        for (const permissionId of await idsOf(trx, T.permissions, 'Permission', names, guard)) {
          await link(trx, T.subjectPermissions, { ...base, permission_id: permissionId })
        }
      })
    },

    async revokePermissionTo(subject, permission, scope) {
      const key = subjectKey(subject)
      const guard = guardOf(scope)
      const scopeValue = scopeOf(scope)
      const name = permissionName(permission)
      const scoped = await hasScopeColumn()
      if (scopeValue !== undefined && !scoped) return false
      const db = database()
      const record = await findRecord(db, T.permissions, name, guard)
      const base = scoped ? { ...key, scope: scopeValue ?? '' } : key
      return record === undefined ? false : unlink(db, T.subjectPermissions, { ...base, permission_id: record.id })
    },

    async hasRole(subject, role, scope) {
      return (await rolesOf(subject, scope)).includes(roleName(role))
    },

    async hasAnyRole(subject, roles, scope) {
      const wanted = roles.map((role) => roleName(role))
      if (wanted.length === 0) return false
      const held = await rolesOf(subject, scope)
      return wanted.some((role) => held.includes(role))
    },

    async hasAllRoles(subject, roles, scope) {
      const wanted = roles.map((role) => roleName(role))
      if (wanted.length === 0) return false
      const held = await rolesOf(subject, scope)
      return wanted.every((role) => held.includes(role))
    },

    async hasPermission(subject, permission, scope) {
      const wanted = permissionName(permission)
      const allowWildcard = scope?.wildcard ?? true
      if (!allowWildcard && wanted === '*') return false
      const held = await permissionsOf(subject, scope)
      return (allowWildcard && held.includes('*')) || held.includes(wanted)
    },

    permissionsOf,
    rolesOf,

    async grantsOf(subject, scope): Promise<AccessGrants> {
      const key = subjectKey(subject)
      const guard = guardOf(scope)
      const scopeValue = scopeOf(scope)
      const db = database()
      const scoped = await hasScopeColumn()
      const [roles, direct, viaRoles] = await Promise.all([
        roleNames(db, key, guard, scopeValue, scoped),
        directPermissionNames(db, key, guard, scopeValue, scoped),
        rolePermissionNames(db, key, guard, scopeValue, scoped),
      ])
      return {
        subject: { type: key.subject_type, id: key.subject_id },
        guard,
        ...(scopeValue === undefined ? {} : { scope: scopeValue }),
        roles: unique(roles),
        permissions: unique([...direct, ...viaRoles]),
      }
    },
  }
}
