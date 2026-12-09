<!-- Copied from docs/how-to/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# How to choose a database engine

SQLite is the default ([ADR 0011](https://docs.factoria.id/adr/0011-sqlite-default-engine)). It needs no server and works in tests out of the box. Use MySQL (also for MariaDB servers, [ADR 0012](https://docs.factoria.id/adr/0012-one-name-for-mysql-and-mariadb)) or PostgreSQL when you deploy to a shared server.

Pick the engine with the environment, so the same code runs everywhere:

<!-- file: config/database.ts -->
```ts
import { databaseFromEnv, defineDatabaseConfig } from '@factoria-js/database'

export default defineDatabaseConfig({
  default: 'main',
  connections: { main: databaseFromEnv() },
})
```

```sh
# development and tests: nothing to set → SQLite at storage/app.db
DB_CONNECTION=mysql    DATABASE_URL=mysql://app:secret@db:3306/app      # MySQL or MariaDB
DATABASE_URL=postgres://app:secret@db:5432/app                          # the scheme picks PostgreSQL
```

The clients for the server engines (`mysql2` and `pg`) ship with `@factoria-js/database`, so the app installs nothing extra. A client loads only when a connection uses its engine: an app that only uses SQLite never loads either library.

## A MySQL database that works in local time

`mysql()` runs every session in UTC by default. An existing database whose queries use `NOW()`, `CURDATE()` or TIMESTAMP columns in local time (reports cut at local midnight, for example) needs its own zone, or results shift by the offset:

<!-- no-test -->
```ts
import { mysql } from '@factoria-js/database'

mysql({ url: process.env.REPORTS_URL!, timezone: '+07:00' }) // WIB for every session
mysql({ url: process.env.REPORTS_URL!, timezone: 'server' }) // keep whatever time_zone the server uses
```

TIMESTAMP columns still come back as the same `Temporal.Instant`, whatever the zone. Other `mysql2` connection options go in `driverOptions`. Details: the [`@factoria-js/database` README](https://docs.factoria.id/packages/database#mysql-session-time-zone-and-driver-options).

A `caching_sha2_password` account (MySQL 8's default) connecting without TLS needs `driverOptions: { allowPublicKeyRetrieval: true }` or `serverPublicKey`, since `mysql2` 3.26. Prefer TLS; see the README for the trade-off.

## Client databases known only at run time

A service that connects to its clients' own databases (credentials arrive with the request) should use `createConnectionRegistry()` instead of building pools by hand. It keeps at most `maxConnections` pools, closes idle ones, and refuses any host that is not on `allowedHosts`, so a request cannot point the service at an internal address:

<!-- no-test -->
```ts
import { createConnectionRegistry } from '@factoria-js/database'

export const clients = createConnectionRegistry({
  allowedHosts: ['db.client-a.example', '10.20.0.0/16'], // empty (the default) refuses every host
  maxConnections: 50,
  idleMs: 5 * 60_000,
  mysql: { timezone: 'server' }, // mysql() settings for every pool; the target always comes from the spec
})

const db = clients.get({ host, port, database, user, password }) // a normal Database
const { rows } = await db.rawQuery('select count(*) as n from orders where created_at >= ?', [from])
// on shutdown: await clients.closeAll()
```

A hostname that resolves to a loopback, private or link-local address (cloud metadata included, also hidden inside IPv6) is refused unless you list that network, and the pool is pinned to the address that passed the check. Driver settings such as `timezone`, `driverOptions` or `connectRetry` go in the registry's `mysql` (or `postgres`) option and apply to every pool; target keys (`url`, `host`, `port`, credentials, `ssl`) there are ignored, so settings can never redirect a pool. Details: the [`@factoria-js/database` README](https://docs.factoria.id/packages/database).

## Other engines

SQL Server, Oracle, libSQL/Turso and MongoDB are separate packages (`@factoria-js/mssql`, `@factoria-js/oracle`, `@factoria-js/libsql`, `@factoria-js/mongodb`). SQL Server and Oracle support queries, transactions, the ORM and migrations; see each package's README for the engine's own rules (Oracle stores identifiers upper case, so `schema.columns()` returns lower-case names there).

To check that every engine behaves the same for your app, run your own tests against each engine in CI. The framework's own suites do the same: `FCT_REQUIRE_DOCKER=1 pnpm test` runs MySQL 8.4, MariaDB 11.4 and PostgreSQL 17 in containers.
