# 12. Framework repository structure

```text
packages/
  core/ http/ validator/ console/ testing/
  database/ orm/ search/
  fastify/ hono/
  mssql/ oracle/ libsql/ mongodb/ meilisearch/ typesense/ opensearch/
  view/ template/ vite/ inertia/ vue/ lsp/
  session/ security/ auth/ tenancy/
  cache/ queue/ scheduler/ mail/ notifications/ storage/ http-client/ webhooks/ payment/
  broadcast/ i18n/ flags/ env-crypt/ openapi/ graphql/ grpc/ health/ inspector/ admin/ mcp/
scripts/              # CI checks: licences, coverage, budgets, doc examples, code owners, published paths
examples/web/ api/    # the projects `fct new` and `fct new --api` generate, kept in sync by a test
docs/
.github/               # GitHub Actions (ci.yml, release.yml, publish.yml), CODEOWNERS, pull request template
```

There is no `factoria` meta-package and no `create-factoria` yet; `fct new` creates projects.

## Tooling

| Area | Choice | Reason |
|---|---|---|
| Runtime | **Node.js 26 LTS (≥ 26.13.0)**, ESM | No backward compatibility: Node 26 APIs are used directly, without polyfills or fallbacks |
| Language | TypeScript 7 with `erasableSyntaxOnly` + `verbatimModuleSyntax` | The compiler rejects syntax Node cannot run directly |
| Build | `tsc` emits `.js` + `.d.ts` for published packages | Node refuses to run TypeScript inside `node_modules` |
| Dev | `fct serve` runs `.ts` files directly with `node --watch` | No build step during development |
| Test | `node --test` for framework packages; real engines started with the docker CLI ([ADR 0009](../adr/0009-database-engines-through-docker-cli.md)) | No test-runner dependency; conformance suites run against real engines, not mocks |
| Monorepo | pnpm 12 workspaces | Supply-chain settings in [§15](15-releases-and-compatibility.md) |
| CI | GitHub Actions, `.github/workflows/ci.yml`, on GitHub-hosted `ubuntu-24.04` runners | [ADR 0015](../adr/0015-github-hosting-and-package-registry.md) |
| Release | Changesets, one fixed version for every package ([ADR 0017](../adr/0017-lockstep-package-versions.md)); each package is tagged `@factoria/<name>@<version>` and published to the Factoria registry, `registry.factoria.id` | See [§15](15-releases-and-compatibility.md) |
