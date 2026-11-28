# 0010. MariaDB as the default engine, GitHub Actions for CI

- **Status:** Superseded. The engine decision by [ADR 0011](0011-sqlite-default-engine.md) (SQLite is the default) and [ADR 0012](0012-one-name-for-mysql-and-mariadb.md) (`mysql()` replaces `mariadb()`); the CI decision is confirmed by [ADR 0015](0015-github-hosting-and-package-registry.md) (GitHub Actions on hosted runners).
- **Date:** 2026-11-04

## Context

Two open questions were answered by the product owner:

- **Database engines:** apps usually run on MariaDB, but they must be able to choose PostgreSQL, SQLite, or another engine.
- **Code host and CI:** GitHub, with GitHub Actions workflows.

Facts **(tested)** on MariaDB 11.4 (`mariadb:11.4` image):

- The existing `mysql2` driver and the MySQL dialect pass all 45 applicable conformance cases unchanged. The other 3 cases are PostgreSQL-only.
- MariaDB 11 images contain the `mariadb` client but no `mysql` client, and they read `MARIADB_*` environment variables.
- `actions/checkout`, `actions/setup-node`, and `pnpm/action-setup` were checked against the GitHub API on 2026-11-04.

## Decision

**Engines.** We keep all three built-in drivers and make MariaDB the documented default.

- `mariadb(options)` is a connection factory. It uses the `mysql2` driver and the MySQL dialect, so there is one code path to maintain, and it is the first engine in docs, generators, and recipes.
- Every MySQL/MariaDB difference must be expressed in that dialect and proven by the conformance suite on both engines.
- `postgres()` and `sqlite()` stay first-class. A connection is chosen per name in `config/database.ts`, so one app can use several engines.
- `databaseFromEnv()` reads `DB_CONNECTION` (`mariadb`, the default, or `mysql`, `postgres`, `sqlite`) and `DATABASE_URL` / `DB_*`. Switching engines is then a deploy-time setting, not a code change.
- Other engines remain third-party drivers that pass `@factoria-js/database/conformance` (design §8).

**CI.** We run CI on GitHub Actions on GitHub-hosted runners, so npm trusted publishing (OIDC) stays possible.

- `.github/workflows/ci.yml` runs:
  - the core suite on Linux, macOS, and Windows;
  - the database and ORM suites on Linux with Docker against MariaDB, MySQL, and PostgreSQL;
  - typecheck, lint, the type-check budget, documentation examples, and a copyleft license check.
- Actions are pinned to full commit SHAs, with the version in a comment.
- The workflow token is read-only.
- `pnpm install --frozen-lockfile` runs with the workspace supply-chain policy. An action release younger than `minimumReleaseAge` is not adopted. For example, `pnpm/action-setup` v6.1.1, released on 2026-11-03, was skipped for v6.1.0.

## Consequences

- MariaDB-only behaviour is now caught on every push by its own conformance job, instead of being assumed from MySQL.
- `mariadb()` and `mysql()` share their driver. A MariaDB-specific fix must keep MySQL green, and the reverse holds too.
- macOS and Windows runners cannot run Linux containers, so the engine suites run on Linux only. SQLite runs on all three systems.
- Publishing workflows wait until the package registry is chosen.
