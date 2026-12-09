import assert from 'node:assert/strict'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, mock } from 'node:test'
import { auth } from '@factoria-js/auth'
import type { ApiTokenInfo, Guard } from '@factoria-js/auth'
import type { HttpContext } from '@factoria-js/core'
import { createDatabaseManager, createMigrator, database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import type { DatabaseManager } from '@factoria-js/database'
import { http } from '@factoria-js/http'
import type { Router } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { ACCESS_TABLES, access, accessGuard, accessMigration, accessScopeMigration, createAccess, requirePermission, requireRole, subjectOf } from '../src/index.ts'
import type { AccessService, Subject } from '../src/index.ts'

const ana: Subject = { type: 'user', id: 1 }
const bo: Subject = { type: 'user', id: 2 }

/** A temporary sqlite file with the access tables migrated; removed afterwards. */
async function withDatabase(run: (file: string, manager: DatabaseManager) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-access-'))
  const file = join(dir, 'access.sqlite')
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
  try {
    await createMigrator({ database: manager, migrations: { '0001_access': accessMigration() } }).migrate()
    await run(file, manager)
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
}

async function withService(run: (service: AccessService, manager: DatabaseManager) => Promise<void>): Promise<void> {
  await withDatabase((_file, manager) => run(createAccess(() => manager), manager))
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => (error as { code?: string }).code === code)
}

/** A guard for tests: `x-user: 1` signs in as user 1; `x-token: a,b` authenticates as an API token with those abilities. */
function headerGuard(kind: string): Guard {
  return {
    kind,
    authenticate(ctx: HttpContext) {
      const id = ctx.headers.get('x-user')
      if (id === null) return Promise.resolve(undefined)
      const abilities = ctx.headers.get('x-token')
      const token: ApiTokenInfo | undefined =
        abilities === null ? undefined : { id: 't1', name: 'test', abilities: abilities.split(',').filter((entry) => entry !== ''), expiresAt: undefined }
      return Promise.resolve({ user: { id: Number(id) }, abilities: [], ...(token === undefined ? {} : { token }) })
    },
  }
}

interface Harness {
  readonly request: (path: string, user?: number, extra?: Record<string, string>) => Promise<Awaited<ReturnType<Awaited<ReturnType<typeof createTestApp>>['http']['get']>>>
  readonly service: AccessService
}

async function withApp(routes: (router: Router) => void, run: (harness: Harness, test: Awaited<ReturnType<typeof createTestApp>>) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-access-http-'))
  const file = join(dir, 'access.sqlite')
  const dbConfig = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } })
  const test = await createTestApp({
    plugins: [
      http(),
      database(dbConfig),
      access({ guard: 'web' }),
      auth({ guards: { web: accessGuard(headerGuard('header'), { guard: 'web' }), api: accessGuard(headerGuard('token'), { guard: 'api' }) }, default: 'web' }),
    ],
    routes,
  })
  try {
    await createMigrator({ database: test.app.container.make('db') as DatabaseManager, migrations: { '0001_access': accessMigration() } }).migrate()
    const harness: Harness = {
      service: test.app.container.make('access'),
      request: (path, user, extra = {}) => test.http.get(path, { headers: { ...(user === undefined ? {} : { 'x-user': String(user) }), ...extra } }),
    }
    await run(harness, test)
  } finally {
    await test.close()
    await rm(dir, { recursive: true, force: true })
  }
}

describe('migration', () => {
  it('creates the five tables with unique pairs, and down drops them', async () => {
    await withDatabase(async (_file, manager) => {
      for (const table of Object.values(ACCESS_TABLES)) assert.equal(await manager.schema.hasTable(table), true, table)
      await manager.from(ACCESS_TABLES.roles).insert({ name: 'admin', guard: 'web' })
      await manager.from(ACCESS_TABLES.roles).insert({ name: 'admin', guard: 'api' })
      await assert.rejects(manager.from(ACCESS_TABLES.roles).insert({ name: 'admin', guard: 'web' }))
      const migrator = createMigrator({ database: manager, migrations: { '0001_access': accessMigration() } })
      await migrator.rollback()
      for (const table of Object.values(ACCESS_TABLES)) assert.equal(await manager.schema.hasTable(table), false, table)
    })
  })
})

describe('service', () => {
  it('creates roles and permissions idempotently and validates names (FCT_E042)', async () => {
    await withService(async (service, manager) => {
      const first = await service.createRole('admin')
      const again = await service.createRole('admin')
      assert.deepEqual(again, first)
      assert.equal(first.guard, 'web')
      assert.equal(await manager.from(ACCESS_TABLES.roles).count(), 1)
      assert.equal((await service.createPermission('*')).name, '*')
      for (const bad of ['', ' ', 'a b', "x'; drop table access_roles;--", '*x', '-lead', 'a'.repeat(121)]) {
        await rejectsWith(service.createRole(bad), 'FCT_E042')
        await rejectsWith(service.createPermission(bad), 'FCT_E042')
      }
      await rejectsWith(service.createRole(undefined as unknown as string), 'FCT_E042')
      await rejectsWith(service.createRole('ok', { guard: 'bad guard' }), 'FCT_E042')
      await rejectsWith(service.hasPermission({ type: 'user', id: '' }, 'x'), 'FCT_E042')
      await rejectsWith(service.hasPermission({ type: 'u s', id: 1 }, 'x'), 'FCT_E042')
      assert.throws(() => createAccess(() => manager, { guard: 'no good' }), (error: unknown) => (error as { code?: string }).code === 'FCT_E024')
    })
  })

  it('an unknown role or permission cannot be granted (FCT_E073) and leaves nothing behind', async () => {
    await withService(async (service, manager) => {
      await service.createRole('editor')
      await service.createPermission('posts.edit')
      await rejectsWith(service.assignRole(ana, 'ghost'), 'FCT_E073')
      await rejectsWith(service.assignRole(ana, ['editor', 'ghost']), 'FCT_E073')
      assert.deepEqual(await service.rolesOf(ana), [])
      assert.equal(await manager.from(ACCESS_TABLES.subjectRoles).count(), 0)
      await rejectsWith(service.givePermissionTo(ana, 'posts.ghost'), 'FCT_E073')
      await rejectsWith(service.givePermissionToRole('editor', 'posts.ghost'), 'FCT_E073')
      await rejectsWith(service.givePermissionToRole('ghost', 'posts.edit'), 'FCT_E073')
      assert.equal(await service.hasRole(ana, 'ghost'), false)
      assert.equal(await service.hasPermission(ana, 'posts.ghost'), false)
    })
  })

  it('a permission comes directly or through a role, and revoking one leaves the other', async () => {
    await withService(async (service) => {
      await service.createRole('editor')
      await service.createPermission('posts.edit')
      await service.createPermission('posts.delete')
      await service.givePermissionToRole('editor', ['posts.edit'])
      await service.assignRole(ana, 'editor')
      await service.givePermissionTo(bo, 'posts.delete')

      assert.equal(await service.hasPermission(ana, 'posts.edit'), true) // through the role
      assert.equal(await service.hasPermission(ana, 'posts.delete'), false)
      assert.equal(await service.hasPermission(bo, 'posts.delete'), true) // direct
      assert.equal(await service.hasPermission(bo, 'posts.edit'), false)

      await service.givePermissionTo(ana, 'posts.edit') // both ways at once
      assert.deepEqual(await service.permissionsOf(ana), ['posts.edit']) // listed once
      assert.equal(await service.revokePermissionTo(ana, 'posts.edit'), true)
      assert.equal(await service.hasPermission(ana, 'posts.edit'), true) // the role still gives it
      assert.equal(await service.revokePermissionTo(ana, 'posts.edit'), false)
      assert.equal(await service.revokePermissionFromRole('editor', 'posts.edit'), true)
      assert.equal(await service.hasPermission(ana, 'posts.edit'), false)
      assert.equal(await service.revokePermissionFromRole('editor', 'posts.edit'), false)
      assert.equal(await service.revokePermissionFromRole('ghost', 'posts.edit'), false)
    })
  })

  it('grants are idempotent and the id 7 and "7" are one subject', async () => {
    await withService(async (service, manager) => {
      await service.createRole('admin')
      await service.createPermission('x')
      await service.givePermissionToRole('admin', 'x')
      await service.givePermissionToRole('admin', ['x', 'x'])
      await service.assignRole({ type: 'user', id: 7 }, 'admin')
      await service.assignRole({ type: 'user', id: '7' }, ['admin', 'admin'])
      await service.givePermissionTo({ type: 'user', id: 7 }, 'x')
      await service.givePermissionTo({ type: 'user', id: '7' }, 'x')
      assert.equal(await manager.from(ACCESS_TABLES.rolePermissions).count(), 1)
      assert.equal(await manager.from(ACCESS_TABLES.subjectRoles).count(), 1)
      assert.equal(await manager.from(ACCESS_TABLES.subjectPermissions).count(), 1)
      assert.equal(await service.hasRole({ type: 'user', id: '7' }, 'admin'), true)
      // Another type with the same id is another subject.
      assert.equal(await service.hasRole({ type: 'team', id: 7 }, 'admin'), false)
    })
  })

  it('hasRole, hasAnyRole and hasAllRoles; an empty list never matches', async () => {
    await withService(async (service) => {
      for (const role of ['admin', 'editor', 'viewer']) await service.createRole(role)
      await service.assignRole(ana, ['admin', 'editor'])
      assert.deepEqual(await service.rolesOf(ana), ['admin', 'editor'])
      assert.equal(await service.hasRole(ana, 'admin'), true)
      assert.equal(await service.hasRole(ana, 'viewer'), false)
      assert.equal(await service.hasAnyRole(ana, ['viewer', 'editor']), true)
      assert.equal(await service.hasAnyRole(ana, ['viewer']), false)
      assert.equal(await service.hasAllRoles(ana, ['admin', 'editor']), true)
      assert.equal(await service.hasAllRoles(ana, ['admin', 'viewer']), false)
      assert.equal(await service.hasAnyRole(ana, []), false)
      assert.equal(await service.hasAllRoles(ana, []), false)
    })
  })

  it('syncRoles makes the roles exactly the given ones, in one step, and is all-or-nothing', async () => {
    await withService(async (service) => {
      for (const role of ['admin', 'editor', 'viewer']) await service.createRole(role)
      await service.createRole('api-admin', { guard: 'api' })
      await service.assignRole(ana, ['admin', 'editor'])
      await service.assignRole(ana, 'api-admin', { guard: 'api' })
      await service.syncRoles(ana, ['editor', 'viewer'])
      assert.deepEqual(await service.rolesOf(ana), ['editor', 'viewer'])
      assert.deepEqual(await service.rolesOf(ana, { guard: 'api' }), ['api-admin']) // another guard is untouched
      await rejectsWith(service.syncRoles(ana, ['admin', 'ghost']), 'FCT_E073')
      assert.deepEqual(await service.rolesOf(ana), ['editor', 'viewer']) // the failed sync changed nothing
      await service.syncRoles(ana, [])
      assert.deepEqual(await service.rolesOf(ana), [])
      assert.deepEqual(await service.rolesOf(ana, { guard: 'api' }), ['api-admin'])
    })
  })

  it('guards are separate: a role, a permission and a grant of one guard never leak into another', async () => {
    await withService(async (service) => {
      await service.createRole('admin') // web
      await service.createRole('admin', { guard: 'api' })
      await service.createPermission('posts.edit')
      await service.createPermission('posts.edit', { guard: 'api' })
      await service.givePermissionToRole('admin', 'posts.edit')
      await service.assignRole(ana, 'admin')

      assert.equal(await service.hasRole(ana, 'admin'), true)
      assert.equal(await service.hasRole(ana, 'admin', { guard: 'api' }), false)
      assert.equal(await service.hasPermission(ana, 'posts.edit'), true)
      assert.equal(await service.hasPermission(ana, 'posts.edit', { guard: 'api' }), false)
      // A role of one guard cannot be given a permission of another, nor be assigned under another guard.
      await service.createPermission('only.api', { guard: 'api' })
      await rejectsWith(service.givePermissionToRole('admin', 'only.api'), 'FCT_E073')
      await service.createRole('web-only')
      await rejectsWith(service.assignRole(ana, 'web-only', { guard: 'api' }), 'FCT_E073')
      assert.deepEqual(await service.permissionsOf(ana, { guard: 'api' }), [])
    })
  })

  it('a permission "*" means everything, and a role can carry it', async () => {
    await withService(async (service) => {
      await service.createPermission('*')
      await service.createRole('root')
      await service.givePermissionToRole('root', '*')
      await service.assignRole(ana, 'root')
      assert.equal(await service.hasPermission(ana, 'anything.at.all'), true)
      assert.equal(await service.hasPermission(bo, 'anything.at.all'), false)
      await service.givePermissionTo(bo, '*') // a direct "*" counts too
      assert.equal(await service.hasPermission(bo, 'posts.edit'), true)
      assert.equal(await service.hasPermission(ana, 'x', { guard: 'api' }), false) // "*" of web is not "*" of api
    })
  })

  it('subjectOf builds a subject from an auth user', async () => {
    assert.deepEqual(subjectOf({ id: 5 }), { type: 'user', id: 5 })
    assert.deepEqual(subjectOf({ id: 'u-5' }, 'member'), { type: 'member', id: 'u-5' })
    await withService(async (service) => assert.deepEqual(service.subject({ id: 9 }), { type: 'user', id: 9 }))
  })

  it('grantsOf returns roles and permissions together', async () => {
    await withService(async (service) => {
      await service.createRole('editor')
      await service.createPermission('posts.edit')
      await service.createPermission('posts.read')
      await service.givePermissionToRole('editor', 'posts.edit')
      await service.assignRole(ana, 'editor')
      await service.givePermissionTo(ana, 'posts.read')
      assert.deepEqual(await service.grantsOf(ana), { subject: { type: 'user', id: '1' }, guard: 'web', roles: ['editor'], permissions: ['posts.edit', 'posts.read'] })
    })
  })

  it('deleting a role removes what depends on it (cascade)', async () => {
    await withService(async (service, manager) => {
      await service.createRole('temp')
      await service.createPermission('p')
      await service.givePermissionToRole('temp', 'p')
      await service.assignRole(ana, 'temp')
      await manager.rawQuery('PRAGMA foreign_keys = ON')
      await manager.from(ACCESS_TABLES.roles).where('name', 'temp').delete()
      assert.equal(await service.hasPermission(ana, 'p'), false)
    })
  })
})

/** Routes behind `requireRole` and `requirePermission`, on the default (`web`) and the `api` guard. */
const routes = (router: Router): void => {
  router.get('/needs-role', { use: ['auth', requireRole('admin')] }, () => ({ ok: true }))
  router.get('/needs-any-role', { use: ['auth', requireRole('admin', 'editor')] }, () => ({ ok: true }))
  router.get('/needs-permission', { use: ['auth', requirePermission('posts.edit')] }, () => ({ ok: true }))
  router.get('/no-auth-middleware', { use: [requirePermission('posts.edit')] }, () => ({ ok: true }))
  router.get('/api/needs-role', { use: ['auth:api', requireRole('admin')] }, () => ({ ok: true }))
  router.get('/ghost-role', { use: ['auth', requireRole('ghost')] }, () => ({ ok: true }))
  router.get('/can', { use: ['auth'] }, ({ auth: a }) => ({ edit: a.can('posts.edit'), delete: a.can('posts.delete') }))
}

/** One route with three stacked checks, to count how often the grants are loaded. */
const manyChecksRoutes = (router: Router): void => {
  router.get('/many', { use: ['auth', requirePermission('posts.edit'), requireRole('editor'), requirePermission('posts.edit', 'x.y')] }, ({ auth: a }) => ({
    edit: a.can('posts.edit'),
    again: a.can('posts.edit'),
  }))
}

/** Routes on the `api` guard, where a token may narrow the user. */
const tokenRoutes = (router: Router): void => {
  router.get('/edit', { use: ['auth:api', requirePermission('posts.edit')] }, () => ({ ok: true }))
  router.get('/read', { use: ['auth:api', requirePermission('posts.read')] }, () => ({ ok: true }))
  router.get('/can', { use: ['auth:api'] }, ({ auth: a }) => ({ edit: a.can('posts.edit'), read: a.can('posts.read') }))
}

describe('middleware', () => {
  it('ACCEPTANCE: no user is 401 FCT_E093, no access is 403 FCT_E094, both as problem+json', async () => {
    await withApp(routes, async ({ request, service }) => {
      await service.createRole('admin')
      await service.createPermission('posts.edit')
      await service.assignRole(ana, 'admin')
      await service.givePermissionTo(ana, 'posts.edit')

      for (const path of ['/needs-role', '/needs-any-role', '/needs-permission', '/no-auth-middleware']) {
        const anonymous = await request(path)
        anonymous.assertProblem(401, 'FCT_E093')
        assert.equal(anonymous.headers.get('content-type'), 'application/problem+json')
      }
      ;(await request('/no-auth-middleware', 1)).assertProblem(401, 'FCT_E093') // a user, but no auth middleware ran: still closed

      const denied = await request('/needs-role', 2)
      denied.assertProblem(403, 'FCT_E094')
      assert.equal(denied.headers.get('content-type'), 'application/problem+json')
      assert.equal(denied.json<{ code: string }>().code, 'FCT_E094')
      ;(await request('/needs-permission', 2)).assertProblem(403, 'FCT_E094')
      ;(await request('/needs-role', 1)).assertStatus(200)
      ;(await request('/needs-any-role', 1)).assertStatus(200)
      ;(await request('/needs-permission', 1)).assertStatus(200)
    })
  })

  it('an unknown role in requireRole fails closed (403), a malformed one throws when the route is defined', async () => {
    await withApp(routes, async ({ request }) => {
      ;(await request('/ghost-role', 1)).assertProblem(403, 'FCT_E094')
    })
    assert.throws(() => requireRole('bad name'), (error: unknown) => (error as { code?: string }).code === 'FCT_E042')
    assert.throws(() => requirePermission(), (error: unknown) => (error as { code?: string }).code === 'FCT_E042')
  })

  it('the roles of another guard do not open a route', async () => {
    await withApp(routes, async ({ request, service }) => {
      await service.createRole('admin') // web
      await service.assignRole(ana, 'admin')
      ;(await request('/needs-role', 1)).assertStatus(200)
      ;(await request('/api/needs-role', 1)).assertProblem(403, 'FCT_E094') // admin on web only
      await service.createRole('admin', { guard: 'api' })
      await service.assignRole(ana, 'admin', { guard: 'api' })
      ;(await request('/api/needs-role', 1)).assertStatus(200)
    })
  })

  it('"*" opens every permission route, but not a role route', async () => {
    await withApp(routes, async ({ request, service }) => {
      await service.createPermission('*')
      await service.givePermissionTo(ana, '*')
      ;(await request('/needs-permission', 1)).assertStatus(200)
      ;(await request('/needs-role', 1)).assertProblem(403, 'FCT_E094')
    })
  })

  it('ctx.auth.can honours database permissions (direct, through a role, and "*")', async () => {
    await withApp(routes, async ({ request, service }) => {
      await service.createRole('editor')
      await service.createPermission('posts.edit')
      await service.createPermission('posts.delete')
      await service.givePermissionToRole('editor', 'posts.edit')
      await service.assignRole(ana, 'editor')
      await service.givePermissionTo(bo, 'posts.delete')
      assert.deepEqual((await request('/can', 1)).assertStatus(200).json(), { edit: true, delete: false })
      assert.deepEqual((await request('/can', 2)).assertStatus(200).json(), { edit: false, delete: true })
      assert.deepEqual((await request('/can', 3)).assertStatus(200).json(), { edit: false, delete: false })
      await service.createPermission('*')
      await service.givePermissionTo({ type: 'user', id: 3 }, '*')
      assert.deepEqual((await request('/can', 3)).assertStatus(200).json(), { edit: true, delete: true })
      ;(await request('/can')).assertProblem(401, 'FCT_E093')
    })
  })

  it('changes in the database show on the next request', async () => {
    await withApp(routes, async ({ request, service }) => {
      await service.createPermission('posts.edit')
      ;(await request('/needs-permission', 1)).assertProblem(403, 'FCT_E094')
      await service.givePermissionTo(ana, 'posts.edit')
      ;(await request('/needs-permission', 1)).assertStatus(200)
      await service.revokePermissionTo(ana, 'posts.edit')
      ;(await request('/needs-permission', 1)).assertProblem(403, 'FCT_E094')
    })
  })

  it('loads the grants once per request, however many checks run', async () => {
    await withApp(manyChecksRoutes, async ({ request, service }) => {
      await service.createRole('editor')
      await service.createPermission('posts.edit')
      await service.assignRole(ana, 'editor')
      await service.givePermissionTo(ana, 'posts.edit')
      const spy = mock.method(service, 'grantsOf')
      assert.deepEqual((await request('/many', 1)).assertStatus(200).json(), { edit: true, again: true })
      assert.equal(spy.mock.callCount(), 1)
      ;(await request('/many', 1)).assertStatus(200)
      assert.equal(spy.mock.callCount(), 2) // one more request, one more load: nothing is cached across requests
    })
  })
})

describe('token narrowing', () => {
  it('a token lists what it may do; the user\'s own permissions only count inside it', async () => {
    await withApp(tokenRoutes, async ({ request, service }) => {
      await service.createPermission('posts.edit', { guard: 'api' })
      await service.createPermission('posts.read', { guard: 'api' })
      await service.givePermissionTo(ana, ['posts.edit', 'posts.read'], { guard: 'api' })
      ;(await request('/edit', 1)).assertStatus(200) // no token: the user's own permissions
      ;(await request('/edit', 1, { 'x-token': 'posts.read' })).assertProblem(403, 'FCT_E094')
      ;(await request('/read', 1, { 'x-token': 'posts.read' })).assertStatus(200)
      ;(await request('/edit', 1, { 'x-token': '*' })).assertStatus(200)
      ;(await request('/edit', 1, { 'x-token': '' })).assertProblem(403, 'FCT_E094')
      // The token decides ctx.auth.can: database permissions are not merged into a token.
      assert.deepEqual((await request('/can', 1, { 'x-token': 'posts.read' })).json(), { edit: false, read: false })
      // A token does not give a user what the user lacks.
      ;(await request('/edit', 2, { 'x-token': 'posts.edit' })).assertProblem(403, 'FCT_E094')
    })
  })

  it('a user with "*" is limited to what the token lists', async () => {
    await withApp(tokenRoutes, async ({ request, service }) => {
      await service.createPermission('*', { guard: 'api' })
      await service.givePermissionTo(ana, '*', { guard: 'api' })
      ;(await request('/edit', 1)).assertStatus(200)
      ;(await request('/edit', 1, { 'x-token': 'posts.read' })).assertProblem(403, 'FCT_E094')
      ;(await request('/read', 1, { 'x-token': 'posts.read' })).assertStatus(200)
    })
  })
})

async function withScopedDatabase(run: (manager: DatabaseManager, service: AccessService) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-access-scoped-'))
  const file = join(dir, 'access.sqlite')
  const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
  try {
    await createMigrator({
      database: manager,
      migrations: { '0001_access': accessMigration(), '0002_access_scope': accessScopeMigration() },
    }).migrate()
    await run(manager, createAccess(() => manager))
  } finally {
    await manager.close()
    await rm(dir, { recursive: true, force: true })
  }
}

describe('scope and wildcard', () => {

  it('accessScopeMigration migrates up and rolls back cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-access-rollback-'))
    const file = join(dir, 'access.sqlite')
    const manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } }))
    try {
      await createMigrator({ database: manager, migrations: { '0001_access': accessMigration() } }).migrate()
      const service = createAccess(() => manager)
      await service.createRole('editor')
      await service.assignRole(ana, 'editor')

      const migrator = createMigrator({
        database: manager,
        migrations: { '0001_access': accessMigration(), '0002_access_scope': accessScopeMigration() },
      })
      await migrator.migrate()
      await service.assignRole(ana, 'editor', { scope: 'org:1' })
      assert.equal(await manager.from(ACCESS_TABLES.subjectRoles).count(), 2)

      // Clean up the extra scoped row before rolling back the unique triple index.
      assert.equal(await service.removeRole(ana, 'editor', { scope: 'org:1' }), true)
      await migrator.rollback()
      assert.equal(await manager.schema.hasTable(ACCESS_TABLES.subjectRoles), true)
      const cols = await manager.schema.columns(ACCESS_TABLES.subjectRoles)
      assert.equal(cols.some((col) => col.name === 'scope'), false)
      assert.equal(await createAccess(() => manager).hasRole(ana, 'editor'), true)
    } finally {
      await manager.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('scoped grants apply only to matching scope; unscoped grants apply everywhere', async () => {
    await withScopedDatabase(async (_manager, service) => {
      await service.createRole('editor')
      await service.createRole('viewer')
      await service.createPermission('posts.edit')
      await service.createPermission('posts.read')
      await service.createPermission('billing.manage')
      await service.givePermissionToRole('editor', 'posts.edit')
      await service.givePermissionToRole('viewer', 'posts.read')

      // Unscoped role + permission apply everywhere.
      await service.assignRole(ana, 'viewer')
      await service.givePermissionTo(ana, 'posts.read')
      // Scoped role + permission apply only to org:1.
      await service.assignRole(ana, 'editor', { scope: 'org:1' })
      await service.givePermissionTo(ana, 'billing.manage', { scope: 'org:1' })

      // Unscoped check sees only unscoped grants.
      assert.equal(await service.hasRole(ana, 'viewer'), true)
      assert.equal(await service.hasRole(ana, 'editor'), false)
      assert.equal(await service.hasPermission(ana, 'posts.read'), true)
      assert.equal(await service.hasPermission(ana, 'posts.edit'), false)
      assert.equal(await service.hasPermission(ana, 'billing.manage'), false)

      // Matching scope sees unscoped + org:1 grants.
      assert.equal(await service.hasRole(ana, 'viewer', { scope: 'org:1' }), true)
      assert.equal(await service.hasRole(ana, 'editor', { scope: 'org:1' }), true)
      assert.equal(await service.hasPermission(ana, 'posts.edit', { scope: 'org:1' }), true)
      assert.equal(await service.hasPermission(ana, 'billing.manage', { scope: 'org:1' }), true)
      assert.deepEqual(await service.grantsOf(ana, { scope: 'org:1' }), {
        subject: { type: 'user', id: '1' },
        guard: 'web',
        scope: 'org:1',
        roles: ['editor', 'viewer'],
        permissions: ['billing.manage', 'posts.edit', 'posts.read'],
      })

      // Different scope sees only unscoped grants.
      assert.equal(await service.hasRole(ana, 'editor', { scope: 'org:2' }), false)
      assert.equal(await service.hasPermission(ana, 'posts.edit', { scope: 'org:2' }), false)
      assert.equal(await service.hasPermission(ana, 'posts.read', { scope: 'org:2' }), true)

      // syncRoles and revocations isolate per scope.
      await service.syncRoles(ana, ['viewer'], { scope: 'org:1' })
      assert.equal(await service.hasRole(ana, 'editor', { scope: 'org:1' }), false)
      assert.equal(await service.hasRole(ana, 'viewer'), true) // unscoped untouched
      assert.equal(await service.removeRole(ana, 'viewer', { scope: 'org:1' }), true)
      assert.equal(await service.hasRole(ana, 'viewer'), true) // unscoped still untouched
      assert.equal(await service.revokePermissionTo(ana, 'billing.manage'), false) // unscoped doesn't remove org:1
      assert.equal(await service.revokePermissionTo(ana, 'billing.manage', { scope: 'org:1' }), true)
    })
  })

  it('rejects scoped writes before accessScopeMigration() and rejects invalid scope names (FCT_E042)', async () => {
    await withService(async (service) => {
      await service.createRole('editor')
      await service.createPermission('posts.edit')
      await rejectsWith(service.assignRole(ana, 'editor', { scope: 'org:1' }), 'FCT_E075')
      await rejectsWith(service.assignRole(ana, 'editor', { scope: '' }), 'FCT_E042')
      await rejectsWith(service.hasPermission(ana, 'posts.edit', { scope: 'bad scope' }), 'FCT_E042')
      assert.equal(await service.removeRole(ana, 'editor', { scope: 'org:1' }), false)
    })
  })

  it('wildcard: false refuses "*" on hasPermission and requirePermission', async () => {
    await withScopedDatabase(async (_manager, service) => {
      await service.createPermission('*')
      await service.createPermission('posts.edit')
      await service.givePermissionTo(ana, '*')
      assert.equal(await service.hasPermission(ana, 'posts.edit'), true)
      assert.equal(await service.hasPermission(ana, 'posts.edit', { wildcard: false }), false)
      assert.equal(await service.hasPermission(ana, '*', { wildcard: false }), false)
      await service.givePermissionTo(ana, 'posts.edit')
      assert.equal(await service.hasPermission(ana, 'posts.edit', { wildcard: false }), true)
    })
  })

  it('middleware supports scope (static and dynamic) and wildcard: false', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fct-access-mw-scoped-'))
    const file = join(dir, 'access.sqlite')
    const dbConfig = defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file }) } })
    const test = await createTestApp({
      plugins: [
        http(),
        database(dbConfig),
        access({ guard: 'web' }),
        auth({ guards: { web: accessGuard(headerGuard('header'), { guard: 'web' }), api: accessGuard(headerGuard('token'), { guard: 'api' }) }, default: 'web' }),
      ],
      routes: (router) => {
        router.get('/orgs/:orgId/edit', { use: ['auth', requirePermission('posts.edit', { scope: (ctx) => `org:${ctx.params.orgId}` })] }, () => ({ ok: true }))
        router.get('/orgs/:orgId/admin', { use: ['auth', requireRole('admin', { scope: (ctx) => `org:${ctx.params.orgId}` })] }, () => ({ ok: true }))
        router.get('/strict-edit', { use: ['auth', requirePermission('posts.edit', { wildcard: false })] }, () => ({ ok: true }))
        router.get('/api/strict-edit', { use: ['auth:api', requirePermission('posts.edit', { wildcard: false })] }, () => ({ ok: true }))
      },
    })
    try {
      const db = test.app.container.make('db') as DatabaseManager
      await createMigrator({
        database: db,
        migrations: { '0001_access': accessMigration(), '0002_access_scope': accessScopeMigration() },
      }).migrate()
      const service = test.app.container.make('access')
      await service.createRole('admin')
      await service.createPermission('posts.edit')
      await service.createPermission('*')
      await service.assignRole(ana, 'admin', { scope: 'org:1' })
      await service.givePermissionTo(ana, 'posts.edit', { scope: 'org:1' })
      await service.givePermissionTo(bo, '*')

      ;(await test.http.get('/orgs/1/edit', { headers: { 'x-user': '1' } })).assertStatus(200)
      ;(await test.http.get('/orgs/2/edit', { headers: { 'x-user': '1' } })).assertProblem(403, 'FCT_E094')
      ;(await test.http.get('/orgs/1/admin', { headers: { 'x-user': '1' } })).assertStatus(200)
      ;(await test.http.get('/orgs/2/admin', { headers: { 'x-user': '1' } })).assertProblem(403, 'FCT_E094')

      // bo has '*' only, so strict-edit refuses bo until posts.edit is granted directly.
      ;(await test.http.get('/strict-edit', { headers: { 'x-user': '2' } })).assertProblem(403, 'FCT_E094')
      await service.givePermissionTo(bo, 'posts.edit')
      ;(await test.http.get('/strict-edit', { headers: { 'x-user': '2' } })).assertStatus(200)

      // API token with 'posts.edit' cannot piggyback on a user's '*' when wildcard: false.
      await service.createPermission('*', { guard: 'api' })
      await service.givePermissionTo(bo, '*', { guard: 'api' })
      ;(await test.http.get('/api/strict-edit', { headers: { 'x-user': '2', 'x-token': 'posts.edit' } })).assertProblem(403, 'FCT_E094')
    } finally {
      await test.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
