# @factoria-js/mssql

SQL Server driver for `@factoria-js/database`. It talks TDS through `mssql` (over `tedious`, pure JavaScript), which is imported on first connect, so an app that never uses SQL Server never loads it.

<!-- no-test -->
```ts
import { createDatabaseManager, defineDatabaseConfig } from '@factoria-js/database'
import { mssql } from '@factoria-js/mssql'

const db = createDatabaseManager(
  defineDatabaseConfig({
    default: 'main',
    connections: { main: mssql({ host: '127.0.0.1', user: 'sa', password: process.env.MSSQL_PASSWORD ?? '', database: 'app' }) },
  }),
)
const rows = await db.from('users').where('id', 1).orderBy('id').limit(10).get()
console.log(rows.length)
await db.close()
```

## Dialect

- Identifiers are bracket-quoted (`[users]`); bindings are `@p1, @p2, …` with an explicit SQL type per value.
- Pagination is `order by … offset @p rows fetch next @p rows only`; a query without `orderBy()` gets `order by (select null)`.
- `insert` uses `OUTPUT inserted.*`, so the generated rows come back like `RETURNING`.
- Values: `bit` ↔ boolean, `bigint` ↔ `number | bigint` (every digit kept), `date` ↔ `Temporal.PlainDate`, `datetime2` ↔ `Temporal.PlainDateTime`, `datetimeoffset` ↔ `Temporal.Instant`, microseconds kept.
- Savepoints are `save transaction` / `rollback transaction`. DDL is transactional.
- Schema builder and migrations: `increments()` is `int identity(1,1) primary key`, `addColumn` writes `alter table [t] add …`, `renameColumn` runs `sp_rename`, `dropColumn` first drops the column's default constraint, `dropIndex` is `drop index if exists [i] on [t]`, and `hasTable`/`columns` read `sys.tables` and `INFORMATION_SCHEMA.COLUMNS` of the current schema (ADR 0014).
- Cancellation sends a TDS attention (`request.cancel()`), and the connection stays pooled.
- Errors are `FCT_E071` with the SQL Server error number in `meta.engineCode` (2627 unique, 547 foreign key, 515 not null).

## Conformance

`FCT_REQUIRE_DOCKER=1 node --no-warnings --test packages/mssql/test/conformance.test.ts` starts a throwaway container, runs the conformance cases, and removes the container. On x64 the image is `mcr.microsoft.com/mssql/server:2022-latest`. On arm64 it is `mcr.microsoft.com/azure-sql-edge:latest`, because the amd64 SQL Server image cannot start under QEMU. `FCT_MSSQL_IMAGE` overrides the image. Every area runs, including `migrations`.
