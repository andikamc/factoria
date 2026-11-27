# 0011. SQLite as the default database engine

- **Status:** Accepted
- **Date:** 2026-11-04
- **Supersedes:** the engine part of [ADR 0010](0010-mariadb-default-and-github-actions.md). Its CI decision stands.

## Context

[ADR 0010](0010-mariadb-default-and-github-actions.md) made MariaDB the default engine after the first answer on database engines. The product owner then corrected it: the default should be SQLite, not MariaDB or MySQL, and the other engines stay available.

SQLite runs on the built-in `node:sqlite`. A new app with the default therefore needs no database server, no container, and no client library. already proves that an app using only SQLite never loads `pg` or `mysql2` **(tested)**.

## Decision

SQLite is the default engine. MariaDB, MySQL, and PostgreSQL stay first-class, and nothing about their drivers or conformance runs changes.

- `databaseFromEnv()` resolves the engine in this order:
  1. `DB_CONNECTION`, when set: `sqlite`, `mariadb`, `mysql`, `postgres`, `pgsql`, or `postgresql`.
  2. Otherwise, the scheme of `DATABASE_URL` (`postgres://`, `postgresql://`, `mariadb://`, `mysql://`). A configured URL is therefore never silently ignored in favour of a local file.
  3. Otherwise, SQLite at `DB_DATABASE`, or `storage/app.db` by default.

  An unknown engine or scheme fails with `FCT_E070` and lists the supported engines.
- Docs, examples, and generated code lead with `sqlite()`. `mariadb()` remains the factory for MariaDB.
- CI keeps running the full conformance and ORM suites on MariaDB 11.4, MySQL 8.4, and PostgreSQL 17, and on SQLite in the `test` job (Linux; macOS and Windows when runners exist, see [ADR 0015](0015-github-hosting-and-package-registry.md)).

## Consequences

- `pnpm test` exercises the default engine without Docker, so the default is also the most-tested engine.
- Production apps on a server engine must set `DB_CONNECTION` or `DATABASE_URL`. `fct check --deploy` lists the connections it reaches.
- SQLite has limits that a deployment must accept or work around. It allows one writer at a time (WAL mode is on for files). Its `ALTER TABLE` is limited. It has no `CONCURRENTLY` indexes, so the PostgreSQL rules do not apply.
