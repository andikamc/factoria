# Architecture decision records

Each record documents one architecturally significant decision: one that affects structure, non-functional characteristics, dependencies, interfaces, or construction techniques.

## Rules

- One decision per file, named `NNNN-short-title.md`.
- Numbers are sequential and never reused.
- A reversed decision is kept and marked **Superseded by ADR NNNN**; the new ADR links back.
- New proposals start with status **Proposed** and need one approval besides the author's.
- Copy [`template.md`](template.md) to start a new record.

Format: Michael Nygard, [Documenting Architecture Decisions](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions).

## Index

| ADR | Title | Status |
|---|---|---|
| [0001](0001-node-26-lts-only.md) | Node.js 26 LTS only, no backward compatibility | Accepted |
| [0002](0002-no-decorators.md) | No decorators; run TypeScript directly on Node | Accepted |
| [0003](0003-no-request-scope.md) | No request-scoped services; request context in `AsyncLocalStorage` | Accepted |
| [0004](0004-plain-names-and-fct-cli.md) | Plain package names and the `fct` CLI | Accepted |
| [0005](0005-mit-license.md) | MIT license | Accepted |
| [0006](0006-monorepo-tooling-and-locked-contracts.md) | Monorepo tooling and locked package contracts | Accepted |
| [0007](0007-declarative-recipes-for-fct-add.md) | Declarative recipes for `fct add` | Accepted |
| [0008](0008-phase-0-spike-results.md) | Phase 0 spike results: type-check budget and property tests | Accepted |
| [0009](0009-database-engines-through-docker-cli.md) | Database conformance engines through the docker CLI | Accepted |
| [0010](0010-mariadb-default-and-github-actions.md) | MariaDB as the default engine, GitHub Actions for CI | Engine part superseded by 0011 and 0012; CI confirmed by 0015 |
| [0011](0011-sqlite-default-engine.md) | SQLite as the default database engine | Accepted |
| [0012](0012-one-name-for-mysql-and-mariadb.md) | One engine name, `mysql`, for MySQL and MariaDB | Accepted |
| [0013](0013-solo-maintainer-with-ai-review.md) | One maintainer, with AI agents as the second reviewer | Accepted |
| [0014](0014-dialect-hooks-for-more-engines.md) | Optional dialect hooks for more SQL engines | Accepted |
| [0015](0015-github-hosting-and-package-registry.md) | GitHub for code and CI; `@factoria-js/*` on npmjs, mirrored to GitHub Packages | Superseded in part by 0026 |
| [0016](0016-spreadsheet-package.md) | A streaming spreadsheet package, and an asynchronous export writer in reports | Accepted |
| [0017](0017-lockstep-package-versions.md) | One lockstep version for every package | Accepted |
| [0018](0018-generic-app-features-and-storage-api.md) | Generic app features in the framework, and a Laravel-level storage API | Accepted |
| [0019](0019-spreadsheet-pictures.md) | Pictures in the streaming workbook writer | Accepted |
| [0020](0020-general-helpers-batch-a.md) | General helpers for apps (batch A) | Accepted |
| [0021](0021-group-b-additive-contract-changes.md) | Additive contract changes from the app-needs review (group B) | Accepted |
| [0022](0022-group-c-and-deferred-group-b.md) | Group C and the deferred group B changes from the app-needs review | Accepted |
| [0023](0023-wave-1-contract-additions.md) | Contract additions of the first app-needs wave (recorded after release) | Accepted |
| [0024](0024-auth-user-sql-datatable-spreadsheet-errors.md) | First user from the CLI, datatables over client SQL, and translatable spreadsheet errors | Accepted |
| [0025](0025-app-requests-and-remaining-group-c.md) | App requests and the remaining group C items | Accepted |
| [0026](0026-github-packages-as-the-only-registry.md) | GitHub Packages as the only registry, published automatically on a change under `packages/` | Accepted |
| [0027](0027-bundled-runtime-dependencies-and-batch-4.md) | Bundled runtime dependencies and batch 4 | Accepted |
| [0028](0028-batch-5.md) | Batch 5 | Accepted |
| [0029](0029-support-package.md) | The support package | Accepted |
| [0030](0030-turbine.md) | Turbine, a cluster supervisor | Accepted |
| [0031](0031-compiler.md) | The AOT compiler package (`@factoria-js/compiler`) | Accepted |
