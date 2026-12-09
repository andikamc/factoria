# Factoria documentation

The docs follow [Diátaxis](https://diataxis.fr/) ([design §16](design/16-documentation.md)). Every example in `ts` blocks is type-checked, and the ones that are `node:test` tests run in CI. An example cannot drift from the API.

| Type | Read it when you want to … | Pages |
|---|---|---|
| **Tutorial** | learn by building one app from nothing to production | [From `fct new` to a deployed app](tutorial/first-app.md) |
| **How-to** | finish one task you already know you need | [Getting started with HTTP](guide/getting-started.md) · [Install and update Factoria](how-to/install-and-update.md) · [Choose a database engine](how-to/database-engine.md) · [Protect a browser app](how-to/secure-browser-app.md) · [Issue API tokens](how-to/api-tokens.md) · [Sign in with OIDC](how-to/oidc-sign-in.md) · [Set up AI coding agents](how-to/ai-agents.md) · [Deploy with Docker](how-to/deploy-docker.md) · [Build and check a production app](how-to/compiler.md) · [Release a new version](how-to/release.md) |
| **Reference** | look up exact behaviour, options, and codes | One README per package (table below). Error codes: `fct explain FCT_E…` |
| **Explanation** | understand why it works this way | [Design](design/README.md) · [Architecture decisions](adr/README.md) |

## Packages

Every package has a README; its `ts` examples are type-checked in CI, and the ones written as `node:test` tests run.

| Group | Packages |
|---|---|
| Core | [core](../packages/core/README.md) · [validator](../packages/validator/README.md) · [dto](../packages/dto/README.md) · [collect](../packages/collect/README.md) · [console](../packages/console/README.md) · [testing](../packages/testing/README.md) · [support](../packages/support/README.md) |
| Platform | [turbine](../packages/turbine/README.md) · [telemetry](../packages/telemetry/README.md) · [compiler](../packages/compiler/README.md) |
| HTTP | [http](../packages/http/README.md) · [fastify](../packages/fastify/README.md) · [hono](../packages/hono/README.md) · [http-client](../packages/http-client/README.md) · [openapi](../packages/openapi/README.md) · [graphql](../packages/graphql/README.md) · [grpc](../packages/grpc/README.md) |
| Data | [database](../packages/database/README.md) · [orm](../packages/orm/README.md) · [search](../packages/search/README.md) · [mssql](../packages/mssql/README.md) · [oracle](../packages/oracle/README.md) · [libsql](../packages/libsql/README.md) · [mongodb](../packages/mongodb/README.md) · [meilisearch](../packages/meilisearch/README.md) · [typesense](../packages/typesense/README.md) · [opensearch](../packages/opensearch/README.md) · [media](../packages/media/README.md) · [geoip](../packages/geoip/README.md) |
| Security | [security](../packages/security/README.md) · [form-trap](../packages/form-trap/README.md) · [session](../packages/session/README.md) · [auth](../packages/auth/README.md) · [access](../packages/access/README.md) · [tenancy](../packages/tenancy/README.md) |
| Background and I/O | [cache](../packages/cache/README.md) · [queue](../packages/queue/README.md) · [scheduler](../packages/scheduler/README.md) · [mail](../packages/mail/README.md) · [notifications](../packages/notifications/README.md) · [storage](../packages/storage/README.md) · [webhooks](../packages/webhooks/README.md) · [page-cache](../packages/page-cache/README.md) · [image-optimizer](../packages/image-optimizer/README.md) · [payment](../packages/payment/README.md) · [broadcast](../packages/broadcast/README.md) · [ai](../packages/ai/README.md) · [pdf](../packages/pdf/README.md) · [qrcode](../packages/qrcode/README.md) |
| App features | [i18n](../packages/i18n/README.md) · [flags](../packages/flags/README.md) · [activity-log](../packages/activity-log/README.md) · [taggable](../packages/taggable/README.md) · [sitemap](../packages/sitemap/README.md) · [env-crypt](../packages/env-crypt/README.md) · [health](../packages/health/README.md) · [inspector](../packages/inspector/README.md) · [ignition](../packages/ignition/README.md) · [admin](../packages/admin/README.md) · [mcp](../packages/mcp/README.md) |
| Views | [view](../packages/view/README.md) · [template](../packages/template/README.md) · [vite](../packages/vite/README.md) · [inertia](../packages/inertia/README.md) · [vue](../packages/vue/README.md) · [lsp](../packages/lsp/README.md) |

A site generator (search, versioned pages) is not set up yet; until then these Markdown files are the site, and GitHub renders them as is.
