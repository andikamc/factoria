import { strict as assert } from 'node:assert'
import { beforeEach, describe, it } from 'node:test'
import { createCacheManager, defineCacheConfig, memoryStore } from '@factoria-js/cache'
import { isFactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { Model, col, useDatabase } from '@factoria-js/orm'
import { createTestApp } from '@factoria-js/testing'
import { header, path, runAsTenant, subdomain, tenancy, tenantCache, tenantScoped, enableRowLevelSecurity, withTenantSession } from '../src/index.ts'
import type { Tenant } from '../src/index.ts'
import { forEachEngine } from './engines.ts'

const TENANTS: Readonly<Record<string, Tenant>> = { acme: { id: 'acme' }, globex: { id: 'globex' } }
const lookup = (id: string): Tenant | undefined => TENANTS[id]
const code = (expected: string) => (error: unknown) => isFactoriaError(error) && error.code === expected

export class Invoice extends Model.define('tenancy_invoices', { id: col.increments(), tenantId: col.string(40), total: col.integer() }) {}

describe('tenant resolution', () => {
  it('resolves from subdomain, path or header; an unknown tenant is 404', async () => {
    await using test = await createTestApp({
      plugins: [http(), tenancy({ resolvers: [subdomain('app.example.com'), path('t'), header()], lookup })],
      routes: (router) => {
        router.get('/whoami', { use: ['tenant'] }, ({ tenant }) => ({ tenant: tenant.id }))
        router.get('/t/:tenant/whoami', { use: ['tenant'] }, ({ tenant }) => ({ tenant: tenant.id }))
      },
    })
    // The URL carries the host (a Host header cannot change Request.url).
    assert.equal((await test.http.get('http://acme.app.example.com/whoami')).json<{ tenant: string }>().tenant, 'acme')
    ;(await test.http.get('http://evil.acme.app.example.com/whoami')).assertProblem(404, 'FCT_E114')
    assert.equal((await test.http.get('/t/globex/whoami')).json<{ tenant: string }>().tenant, 'globex')
    assert.equal((await test.http.get('/whoami', { headers: { 'x-tenant': 'acme' } })).json<{ tenant: string }>().tenant, 'acme')
    ;(await test.http.get('/whoami', { headers: { 'x-tenant': 'initech' } })).assertProblem(404, 'FCT_E114')
    ;(await test.http.get('/whoami')).assertProblem(404, 'FCT_E114')
  })
})

describe('cache and workers', () => {
  it('acceptance: a tenant cannot read another tenant cache entries or locks', async () => {
    const cache = tenantCache(createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } })))
    await runAsTenant('acme', lookup, () => cache.put('report', 'acme data'))
    assert.equal(await runAsTenant('globex', lookup, () => cache.get('report')), undefined)
    assert.equal(await runAsTenant('acme', lookup, () => cache.get('report')), 'acme data')
    const held = await runAsTenant('acme', lookup, async () => {
      const lock = cache.lock('export', 10_000)
      return lock.acquire()
    })
    assert.equal(held, true)
    assert.equal(await runAsTenant('globex', lookup, () => cache.lock('export', 10_000).acquire()), true, 'separate lock per tenant')
    await assert.rejects(async () => cache.get('report'), code('FCT_E114'), 'no tenant: fail closed')
  })

  it('acceptance: tagged and flexible cache entries are scoped per tenant', async () => {
    const cache = tenantCache(createCacheManager(defineCacheConfig({ default: 'm', stores: { m: memoryStore() } })))
    const policy = { fresh: 60_000, stale: 60_000 }
    await runAsTenant('acme', lookup, () => cache.tags(['reports']).put('summary', 'acme data', 60_000))
    assert.equal(await runAsTenant('globex', lookup, () => cache.tags(['reports']).get('summary')), undefined, 'tag names are tenant-scoped')
    await runAsTenant('globex', lookup, () => cache.tags(['reports']).flush())
    assert.equal(await runAsTenant('acme', lookup, () => cache.tags(['reports']).get('summary')), 'acme data', 'another tenant flush leaves the entry')
    await runAsTenant('acme', lookup, () => cache.flexible('feed', policy, () => 'acme feed'))
    assert.equal(await runAsTenant('globex', lookup, () => cache.flexible('feed', policy, () => 'globex feed')), 'globex feed', 'flexible key is tenant-scoped')
  })

  it('acceptance: a worker job for an unknown tenant is refused, and a job cannot switch tenant', async () => {
    await assert.rejects(() => runAsTenant('initech', lookup, () => 'ran'), code('FCT_E114'))
    await assert.rejects(() => runAsTenant('acme', lookup, () => runAsTenant('globex', lookup, () => 'ran')), code('FCT_E115'))
  })
})

forEachEngine('tenant-scoped ORM', (engine) => {
  beforeEach(async () => {
    const db = engine.db()
    useDatabase(db)
    await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier('tenancy_invoices')}`)
    db.schema.createTable('tenancy_invoices', (t) => {
      t.increments()
      t.string('tenant_id', 40)
      t.integer('total')
    })
    for (const sql of db.schema.toSQL()) await db.rawQuery(sql)
    ;(db.schema as unknown as { clear(): void }).clear()
  })

  it('acceptance: a tenant cannot read or write another tenant rows through the ORM', async () => {
    const invoices = tenantScoped(Invoice)
    const acme = await runAsTenant('acme', lookup, () => invoices.create({ total: 100 }))
    await runAsTenant('globex', lookup, () => invoices.create({ total: 7 }))
    assert.equal(acme.tenantId, 'acme', 'create() sets the tenant')
    const seen = await runAsTenant('globex', lookup, async () => ((await (invoices.query() as { get(): Promise<Invoice[]> }).get()) as Invoice[]).map((invoice) => invoice.total))
    assert.deepEqual(seen, [7])
    assert.equal(await runAsTenant('globex', lookup, () => invoices.find(acme.id)), undefined, 'another tenant id is not found')
    await assert.rejects(() => runAsTenant('globex', lookup, () => invoices.create({ total: 1, tenantId: 'acme' })), code('FCT_E115'))
  })

  it('PostgreSQL row level security hides other tenants rows below the ORM', async (context) => {
    if (engine.name !== 'postgres') return context.skip('PostgreSQL only')
    const db = engine.db()
    await db.from('tenancy_invoices').insert([{ tenant_id: 'acme', total: 1 }, { tenant_id: 'globex', total: 2 }])
    // RLS does not apply to superusers; run the reads as a plain role.
    await db.rawQuery('drop role if exists fct_app')
    await db.rawQuery('create role fct_app')
    await db.rawQuery('grant select, insert on tenancy_invoices to fct_app')
    await enableRowLevelSecurity(db, 'tenancy_invoices')
    const visible = await runAsTenant('acme', lookup, () =>
      withTenantSession(db, async (trx) => {
        await trx.rawQuery('set local role fct_app')
        return (await trx.rawQuery('select total from tenancy_invoices order by total')).rows.map((row) => Number(row.total))
      }),
    )
    assert.deepEqual(visible, [1])
  })
})
