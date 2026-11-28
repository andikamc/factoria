/** Models and tables for the reports tests, created with the schema builder so every engine gets its own DDL. */
import type { DatabaseManager } from '@factoria-js/database'
import { Model, col } from '@factoria-js/orm'
import { createExportTables, createImportTables } from '../src/index.ts'

export class Company extends Model.define('companies', {
  id: col.increments(),
  name: col.string(80),
  country: col.string(2),
}) {}

export class Customer extends Model.define(
  'customers',
  {
    id: col.increments(),
    code: col.string(40).unique(),
    name: col.string(80),
    city: col.string(40).nullable(),
    companyId: col.integer().nullable(),
    tenantId: col.integer(),
    deletedAt: col.timestamp().nullable(),
  },
  { softDeletes: true },
) {
  company = this.belongsTo(() => Company, { foreignKey: 'companyId' })
  orders = this.hasMany(() => Order)
}

export class Order extends Model.define('orders', {
  id: col.increments(),
  customerId: col.integer(),
  status: col.string(20),
  amount: col.decimal(12, 2),
  cost: col.decimal(12, 2),
  placedAt: col.timestamp(),
  tenantId: col.integer(),
}) {
  customer = this.belongsTo(() => Customer)
}

/** Plain table, no soft deletes: import rollback deletes for real. */
export class Product extends Model.define('products', {
  id: col.increments(),
  sku: col.string(40).unique(),
  name: col.string(80),
  price: col.integer(),
}) {}

const TABLES = ['import_row_changes', 'import_batch_rows', 'import_batches', 'export_runs', 'orders', 'customers', 'companies', 'products']

export async function resetSchema(db: DatabaseManager): Promise<void> {
  for (const table of TABLES) await db.rawQuery(`drop table if exists ${db.dialect.quoteIdentifier(table)}`)
  const before = db.schema.toSQL().length
  db.schema
    .createTable('companies', (t) => {
      t.increments('id')
      t.string('name', 80)
      t.string('country', 2)
    })
    .createTable('customers', (t) => {
      t.increments('id')
      t.string('code', 40).unique()
      t.string('name', 80)
      t.string('city', 40).nullable()
      t.integer('company_id').nullable()
      t.integer('tenant_id')
      t.timestamptz('deleted_at').nullable()
    })
    .createTable('orders', (t) => {
      t.increments('id')
      t.integer('customer_id')
      t.string('status', 20)
      t.decimal('amount', 12, 2)
      t.decimal('cost', 12, 2)
      t.timestamptz('placed_at')
      t.integer('tenant_id')
    })
    .createTable('products', (t) => {
      t.increments('id')
      t.string('sku', 40).unique()
      t.string('name', 80)
      t.integer('price')
    })
  for (const statement of db.schema.toSQL().slice(before)) await db.rawQuery(statement)
  await createExportTables(db)
  await createImportTables(db)
}

const at = (iso: string): Temporal.Instant => Temporal.Instant.from(iso)

/** Two companies, four customers (one soft-deleted), orders across 2026 with several per customer. */
export async function seed(db: DatabaseManager): Promise<void> {
  await db.from('companies').insert([
    { id: 1, name: 'Acme', country: 'ID' },
    { id: 2, name: 'Globex', country: 'SG' },
  ])
  await db.from('customers').insert([
    { id: 1, code: 'C1', name: 'Ann', city: 'Jakarta', company_id: 1, tenant_id: 1, deleted_at: null },
    { id: 2, code: 'C2', name: 'Bob', city: 'Bandung', company_id: 1, tenant_id: 1, deleted_at: null },
    { id: 3, code: 'C3', name: 'Cid 100%', city: 'Singapore', company_id: 2, tenant_id: 2, deleted_at: null },
    { id: 4, code: 'C4', name: 'Dee', city: 'Jakarta', company_id: 2, tenant_id: 1, deleted_at: Temporal.Instant.from('2026-01-01T00:00:00Z') },
  ])
  await db.from('orders').insert([
    // Monday 2026-01-05 … Sunday 2026-01-11 is one ISO week.
    { id: 1, customer_id: 1, status: 'paid', amount: '100.00', cost: '60.00', placed_at: at('2026-01-05T10:00:00Z'), tenant_id: 1 },
    { id: 2, customer_id: 1, status: 'paid', amount: '50.00', cost: '20.00', placed_at: at('2026-01-11T23:30:00Z'), tenant_id: 1 },
    { id: 3, customer_id: 1, status: 'open', amount: '25.00', cost: '10.00', placed_at: at('2026-02-01T08:00:00Z'), tenant_id: 1 },
    { id: 4, customer_id: 2, status: 'paid', amount: '200.00', cost: '150.00', placed_at: at('2026-02-14T12:00:00Z'), tenant_id: 1 },
    { id: 5, customer_id: 3, status: 'paid', amount: '300.00', cost: '100.00', placed_at: at('2026-03-01T00:00:00Z'), tenant_id: 2 },
    { id: 6, customer_id: 4, status: 'paid', amount: '999.00', cost: '1.00', placed_at: at('2026-03-02T00:00:00Z'), tenant_id: 1 },
  ])
}
