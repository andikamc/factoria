# 0009. Database conformance engines through the docker CLI

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-04

## Context

require the database conformance suite to run against real engines "through Testcontainers". The `testcontainers` package (12.2.1) has 15 direct dependencies, and the PostgreSQL and MySQL modules add more. asks for maintainer review of every dependency, and the supply-chain settings in make each new package a policy check.

What the suite needs from Testcontainers is small:

- start a throwaway container;
- map its port to a random host port;
- wait until the engine accepts a query;
- remove the container.

The `docker` CLI does all four.

Facts **(tested)** on macOS with colima (Docker 29.5.2):

- `postgres:17-alpine` accepts queries about 2 s after `docker run`.
- `mysql:8.4` accepts queries about 8 s after `docker run`, but only over TCP once initialization ends. During init it runs a socket-only server, so a socket probe reports ready too early.

## Decision

We will start conformance engines with the docker CLI, in `packages/database/src/conformance/engines.ts`, instead of the `testcontainers` package. The helper works like Testcontainers:

- one container per engine and test file, started with `docker run --rm` on a random host port;
- a random password per run;
- readiness proven by a real query through `docker exec` (`psql … select 1` for PostgreSQL, `mysql -h127.0.0.1 …` over TCP for MySQL);
- the container removed in `after`, and on a failed start.

When Docker is not available the engine suites are skipped with the reason, so `pnpm test` still works on a laptop without Docker. With `FCT_REQUIRE_DOCKER=1`, which CI sets, a missing Docker fails the run instead. Image tags can be overridden with `FCT_POSTGRES_IMAGE` and `FCT_MYSQL_IMAGE`.

## Consequences

- No new dependency tree: the conformance suite adds only `pg` and `mysql2`, which the drivers need anyway.
- The requirement wording "through Testcontainers" is met by pattern, not by package. The acceptance criterion (the suite passes on every built-in driver against real engines) is unchanged.
- Features Testcontainers has and this helper lacks (Ryuk reaper, wait strategies, compose, remote Docker hosts) are not available. A crashed test process can leave a container behind; they are named `factoria-conformance-*` and run with `--rm`, so `docker rm -f $(docker ps -q --filter name=factoria-conformance)` cleans up.
- CI runners need the docker CLI and a daemon. That is already a project dependency.

- **Note (2026-11-25):** CI no longer sets `FCT_REQUIRE_DOCKER` itself; it is a repository variable, and the Docker suites run nightly and on demand (`.github/workflows/ci.yml`).
