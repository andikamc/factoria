import { FactoriaError, createRequestContext, currentContext, definePlugin, disposeRequestContext, runWithContext } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { CacheManager, CacheStore, Lock } from '@factoria-js/cache'
import { createDatabaseManager, defineDatabaseConfig } from '@factoria-js/database'
import type { Database, DbValue, Transaction } from '@factoria-js/database'
import type { ModelCtor } from '@factoria-js/orm'
import type { Tenant, TenancyOptions, TenantLookup, TenantResolver } from './contracts.ts'

const TENANT = Symbol.for('factoria.tenancy.tenant')

/** The tenant of the current request or job; `undefined` outside tenant context. */
export function currentTenant(): Tenant | undefined {
  return currentContext()?.locals.get(TENANT) as Tenant | undefined
}

/** The current tenant, or FCT_E114 when there is none (fail closed). */
export function requireTenant(): Tenant {
  const tenant = currentTenant()
  if (tenant === undefined) throw new FactoriaError('FCT_E114', 'This code runs outside a tenant context.', { expose: true })
  return tenant
}

// ── resolvers ────────────────────────────────────────────────────────────────

/** `acme.example.com` → `acme.example.com` (the whole host, for tenants on their own domains). */
export const domain = (): TenantResolver => (ctx) => ctx.url.hostname.toLowerCase() || undefined

/** `acme.app.example.com` with `base: 'app.example.com'` → `acme`. Anything else resolves to nothing. */
export const subdomain = (base: string): TenantResolver => (ctx) => {
  const host = ctx.url.hostname.toLowerCase()
  const suffix = `.${base.toLowerCase()}`
  if (!host.endsWith(suffix)) return undefined
  const label = host.slice(0, -suffix.length)
  return label === '' || label.includes('.') ? undefined : label
}

/** `/t/acme/...` with `prefix: 't'` → `acme`. */
export const path = (prefix = 't'): TenantResolver => (ctx) => {
  const [first, second] = ctx.url.pathname.split('/').filter(Boolean)
  return first === prefix && second !== undefined ? decodeURIComponent(second) : undefined
}

/** `X-Tenant: acme` (use only behind a gateway that sets it; clients could send any value). */
export const header = (name = 'x-tenant'): TenantResolver => (ctx) => ctx.headers.get(name)?.trim() || undefined

async function resolve(ctx: HttpContext, resolvers: readonly TenantResolver[], lookup: TenantLookup): Promise<Tenant> {
  for (const resolver of resolvers) {
    const identifier = resolver(ctx)
    if (identifier === undefined) continue
    const tenant = await lookup(identifier)
    if (tenant !== undefined) return tenant
    break
  }
  throw new FactoriaError('FCT_E114', 'No tenant matches this request.', { expose: true })
}

/**
 * Runs `work` as `tenantId` (queue workers, scheduled tasks). The tenant is looked up again, so a
 * job for a deleted or unknown tenant is refused (FCT_E114) instead of running unscoped.
 */
export async function runAsTenant<T>(tenantId: string, lookup: TenantLookup, work: () => Promise<T> | T): Promise<T> {
  const tenant = await lookup(tenantId)
  if (tenant === undefined) throw new FactoriaError('FCT_E114', `Tenant "${tenantId}" does not exist.`)
  const outer = currentTenant()
  if (outer !== undefined && outer.id !== tenant.id) throw new FactoriaError('FCT_E115', `Cannot switch from tenant "${outer.id}" to "${tenant.id}" inside one context.`)
  const context = createRequestContext()
  context.locals.set(TENANT, tenant)
  try {
    return await runWithContext(context, async () => work())
  } finally {
    // A failing disposer is reported, never thrown: the work's result or error must not change.
    await disposeRequestContext(context).catch((error: unknown) => {
      process.emitWarning(`Disposing the context of tenant "${tenant.id}" failed: ${String(error)}`, { code: 'FCT_TENANCY_DISPOSE_FAILED' })
    })
  }
}

// ── ORM: column mode ─────────────────────────────────────────────────────────

/**
 * Tenant-scoped access to a model in single-database mode: every query filters on the tenant
 * column, `create()` sets it, and a write naming another tenant is refused with FCT_E115.
 */
export function tenantScoped<M extends ModelCtor>(model: M, column = 'tenantId') {
  if (!(column in model.definition.columns)) throw new FactoriaError('FCT_E082', `${model.definition.table} has no "${column}" attribute for tenant scoping.`)
  const base = model as unknown as {
    query(): { where(attribute: string, value: unknown): unknown }
    create(input: Readonly<Record<string, unknown>>): Promise<InstanceType<M>>
  }
  return {
    query: () => base.query().where(column, requireTenant().id) as ReturnType<M extends { query(): infer Q } ? () => Q : never>,
    async create(input: Readonly<Record<string, unknown>>): Promise<InstanceType<M>> {
      const tenant = requireTenant()
      if (column in input && input[column] !== tenant.id) throw new FactoriaError('FCT_E115', `Refused a write for tenant "${String(input[column])}" from tenant "${tenant.id}".`)
      return base.create({ ...input, [column]: tenant.id })
    },
    async find(id: string | number): Promise<InstanceType<M> | undefined> {
      const query = base.query().where(column, requireTenant().id) as { where(attribute: string, value: unknown): { first(): Promise<InstanceType<M> | undefined> } }
      return query.where(model.definition.primaryKey, id).first()
    },
  }
}

// ── cache: prefixed keys ─────────────────────────────────────────────────────

function prefixedStore(store: CacheStore, prefix: () => string): CacheStore {
  return {
    get: (key) => store.get(prefix() + key),
    put: (key, value, ttlMs) => store.put(prefix() + key, value, ttlMs),
    forget: (key) => store.forget(prefix() + key),
    increment: (key, by, ttlMs) => store.increment(prefix() + key, by, ttlMs),
    add: (key, value, ttlMs) => store.add(prefix() + key, value, ttlMs),
    forgetIfEquals: (key, value) => store.forgetIfEquals(prefix() + key, value),
    // Flushing one tenant would need key enumeration; refuse instead of clearing every tenant.
    flush: () => Promise.reject(new FactoriaError('FCT_E115', 'flush() on a tenant cache would clear every tenant; forget keys one by one.')),
  }
}

/**
 * The cache seen by the current tenant: every key, lock and funnel name is prefixed with the tenant
 * id (`t:<id>:`), so tenants never read each other's entries.
 */
export function tenantCache(cache: CacheManager): CacheManager {
  const prefix = (): string => `t:${requireTenant().id}:`
  const scoped = prefixedStore(cache, prefix)
  return {
    ...scoped,
    names: cache.names,
    store: (name) => prefixedStore(cache.store(name), prefix),
    remember: (key, ttlMs, compute) => cache.remember(prefix() + key, ttlMs, compute),
    lock: (name, ttlMs): Lock => cache.lock(prefix() + name, ttlMs),
    funnel: (name, options) => cache.funnel(prefix() + name, options),
    tags: (names) => cache.tags(names.map((name) => prefix() + name)),
    flexible: (key, policy, compute, options) => cache.flexible(prefix() + key, policy, compute, options),
  }
}

// ── PostgreSQL row level security ────────────────────────────────────────────

/**
 * Turns on PostgreSQL row level security for `table`: rows are visible only when
 * `tenant_id = current_setting('app.tenant_id')`. Use `withTenantSession` to set it per transaction.
 * Superusers and table owners bypass RLS unless FORCE is set, so this also forces it.
 */
export async function enableRowLevelSecurity(db: Database, table: string, column = 'tenant_id'): Promise<void> {
  if (db.dialect.name !== 'postgres') throw new FactoriaError('FCT_E070', 'Row level security is a PostgreSQL feature.')
  const q = (name: string): string => db.dialect.quoteIdentifier(name)
  await db.rawQuery(`alter table ${q(table)} enable row level security`)
  await db.rawQuery(`alter table ${q(table)} force row level security`)
  await db.rawQuery(`drop policy if exists ${q(`${table}_tenant`)} on ${q(table)}`)
  await db.rawQuery(`create policy ${q(`${table}_tenant`)} on ${q(table)} using (${q(column)} = current_setting('app.tenant_id', true)) with check (${q(column)} = current_setting('app.tenant_id', true))`)
}

/** Runs `work` in a transaction where `app.tenant_id` is the current tenant (`SET LOCAL`). */
export async function withTenantSession<T>(db: Database, work: (trx: Transaction) => Promise<T>): Promise<T> {
  const tenant = requireTenant()
  return db.transaction(async (trx) => {
    await trx.rawQuery(`select set_config('app.tenant_id', ${db.dialect.placeholder(0)}, true)`, [tenant.id as DbValue])
    return work(trx)
  })
}

// ── plugin ───────────────────────────────────────────────────────────────────

const tenancyPlugin = definePlugin<TenancyOptions>({
  name: '@factoria-js/tenancy',
  boot({ extend, config, container }) {
    // `use: ['tenant']` resolves the tenant (404 when unknown) and runs the request inside it.
    extend.middleware('tenant', async (ctx, next) => {
      const tenant = await resolve(ctx, config.resolvers, config.lookup)
      const context = currentContext()
      if (context === undefined) throw new FactoriaError('FCT_E114', 'Tenancy needs the request context.')
      const outer = context.locals.get(TENANT) as Tenant | undefined
      if (outer !== undefined && outer.id !== tenant.id) throw new FactoriaError('FCT_E115', 'The request already runs as another tenant.')
      context.locals.set(TENANT, tenant)
      return next()
    })
    extend.context('tenant', () => requireTenant())
    void container
  },
})

/**
 * Database-per-tenant mode: one manager per tenant, created on first use from `connection(tenant)`
 * and cached. `for()` returns the current tenant's database; `close()` closes every opened one.
 */
export function tenantDatabases(connection: NonNullable<TenancyOptions['database']>) {
  const managers = new Map<string, Database & { close(): Promise<void> }>()
  return {
    for(): Database {
      const tenant = requireTenant()
      let manager = managers.get(tenant.id)
      if (manager === undefined) {
        manager = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: connection(tenant) } }))
        managers.set(tenant.id, manager)
      }
      return manager
    },
    async close(): Promise<void> {
      for (const manager of managers.values()) await manager.close()
      managers.clear()
    },
  }
}

/** The tenancy plugin: the `tenant` middleware, `ctx.tenant`, and database-per-tenant connections. */
export function tenancy(options: TenancyOptions) {
  return tenancyPlugin(options)
}

declare module '@factoria-js/core' {
  interface HttpContext {
    /** The resolved tenant; needs the `tenant` middleware (FCT_E114 otherwise). */
    readonly tenant: Tenant
  }
}
