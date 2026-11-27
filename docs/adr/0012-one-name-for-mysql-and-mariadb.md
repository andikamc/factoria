# 0012. One engine name, `mysql`, for MySQL and MariaDB

- **Status:** Accepted
- **Date:** 2026-11-04
- **Amends:** [ADR 0010](0010-mariadb-default-and-github-actions.md), which added a separate `mariadb()` factory and the `DB_CONNECTION=mariadb` value.

## Context

ADR 0010 gave MariaDB its own name in configuration and code: a `mariadb()` factory, `DB_CONNECTION=mariadb`, `mariadb://` URLs, and a `MariadbOptions` type. They all mapped to the `mysql2` driver and the MySQL dialect. The product owner asked for one general name for both servers: `mysql`.

Two names for one engine make apps choose between them for no gain. They also mean documenting which one to use and keeping both alive under the compatibility promise. Nothing has been released, so the extra name can be removed without a deprecation step.

## Decision

`mysql` is the only engine name for MySQL and MariaDB servers.

- `mysql(options)` is the factory for both. `mariadb()`, `MariadbOptions`, `DB_CONNECTION=mariadb`, and the `mariadb://` URL scheme are removed. An unknown name fails with `FCT_E070` and the list `sqlite, mysql, postgres`.
- MariaDB stays supported and tested. The CI `databases` job keeps a separate conformance and ORM run of the `mysql` engine against a MariaDB 11.4 server, next to the MySQL 8.4 server. In test code that server image is named `mariadb-server`, which is a container to start, not a configuration name.
- SQLite stays the default ([ADR 0011](0011-sqlite-default-engine.md)).

## Consequences

- An app uses `mysql()` with `DB_CONNECTION=mysql` and a `mysql://` URL, whether the server is MySQL or MariaDB. MySQL documentation and examples apply to both.
- Behaviour that differs between the two servers must still live in the MySQL dialect and pass on both servers.
- Anyone who tried the unreleased `mariadb()` name gets a type error. At runtime, `DB_CONNECTION=mariadb` fails with `FCT_E070` and names the replacement.
