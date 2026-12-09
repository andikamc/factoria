# Contributing

Thanks for helping with factoria. The packages are in `packages/`; the architecture is in [`docs/design/`](docs/design/README.md) and the decisions in [`docs/adr/`](docs/adr/README.md).

## Before you start

1. Read [`docs/design/`](docs/design/README.md). It is the source of truth for architecture.
2. For a design change, edit the matching file in `docs/design/` first, then implement it. For a significant decision, add an ADR in [`docs/adr/`](docs/adr/README.md) (copy [`template.md`](docs/adr/template.md)).

## Requirements

- Node.js 26 LTS (≥ 26.14.0). Older versions are refused by `devEngines` in `package.json`.
- pnpm 12. Node 26 no longer bundles Corepack, so install it with `npm i -g pnpm@12`.

## Workflow

1. Create a branch from `main`.
2. Make the smallest change that solves one problem.
3. Run `pnpm typecheck`, `pnpm lint` and `pnpm test`. `FCT_REQUIRE_DOCKER=1 pnpm test` also runs the database engine suites; [`.env.example`](.env.example) lists every switch the suites read.
   - CI also runs two guards, `node scripts/support-guard.ts` (fails when a package defines a helper that `@factoria-js/support` exports) and `node scripts/fs-guard.ts` (fails on a direct `node:fs` or `node:fs/promises` import). Import file-system APIs from `@factoria-js/support/fs` or `@factoria-js/support/fs/promises` instead. Only the scripts on the guard's allow-list may import `node:fs`, because they run before `pnpm install`.
4. Changed the starter kit? Regenerate [`examples/api`](examples/api) (the command is at the top of `scripts/examples.test.ts`).
5. Add a changeset (`pnpm changeset`) for anything users would notice.
6. Update the documentation as the [Documentation checklist](#documentation-checklist) says.
7. Open a pull request and fill in its template.

## Documentation checklist

Documentation is part of the change, not a follow-up. For each change, go through this list and tick what applies; the verification commands at the end are what CI runs.

1. **Package README** (`packages/<name>/README.md`) for every user-visible change to a package: new APIs, new options, changed behaviour, and new error codes. Each `ts` example is checked by `scripts/doc-examples.test.ts`; use `<!-- no-test -->` above an illustrative block that cannot run.
2. **Guides.** A change that affects how users do a task updates the matching page in [`docs/how-to/`](docs/how-to/), `docs/guide/` or `docs/tutorial/`. Then run `node scripts/sync-guides.ts`, which copies them into `packages/console/guides/`; commit the copy with the source. CI fails when it drifts (`--check`).
3. **Index.** A new page or package is listed in [`docs/README.md`](docs/README.md).
4. **ADR.** A significant decision gets a new record in [`docs/adr/`](docs/adr/README.md), copied from [`template.md`](docs/adr/template.md). A later change to a decided behaviour is a dated `## Amendment (<date>)` section at the end of that ADR, not an edit of the decision.
5. **Design.** When the architecture changes, update the matching file in [`docs/design/`](docs/design/README.md) and add an `Amendment (<date>)` note where the old text was stated.
6. **JSDoc.** Every new export has a `/** doc comment */`. For a new package, add its entry to [`scripts/doc-coverage.json`](scripts/doc-coverage.json) with the current count of undocumented exports. The baseline only goes down; `node scripts/doc-coverage.ts --update` refuses to raise it.
7. **Changeset.** Run `pnpm changeset` and add one changeset per affected package. Changesets are for the package changelogs, which the release process generates.
8. **Project CHANGELOG.** [`CHANGELOG.md`](CHANGELOG.md) gets its entry in the `chore(release):` commit made after `pnpm changeset version`, using the dated heading and Keep a Changelog sections shown at the top of that file. Do not hand-edit it in a feature commit.
9. **Examples.** When a starter kit changes, regenerate `examples/web` and `examples/api` with the commands at the top of [`scripts/examples.test.ts`](scripts/examples.test.ts).
10. **New package.** Add it to [`.github/CODEOWNERS`](.github/CODEOWNERS) and add a test step for it to [`.github/workflows/ci.yml`](.github/workflows/ci.yml). `node scripts/codeowners-check.ts` fails when a tracked file has no owner.
11. **Verification.** Before the pull request:
    - `node --test scripts/doc-examples.test.ts` checks the README examples.
    - `node scripts/sync-guides.ts --check` checks the guide copy.
    - `node scripts/doc-coverage.ts` checks the JSDoc ratchet.
    - `node scripts/codeowners-check.ts` checks ownership.
    - `node --test scripts/publish-paths.test.ts` checks the publish paths.
    - `pnpm typecheck`, `pnpm lint` and `pnpm test`.

## Review

Every path has a code owner ([`.github/CODEOWNERS`](.github/CODEOWNERS), GitHub syntax: gitignore-style patterns and GitHub user names). Until there is a second maintainer, an AI agent reviews each pull request read-only before merge: it reads the diff and the CI output and reports findings. Paste the summary into the pull request and mark each finding as fixed, or as accepted with a reason ([ADR 0013](docs/adr/0013-solo-maintainer-with-ai-review.md)). A change to a `contracts.ts`, a driver contract, the plugin API, or the release policy starts as a proposed ADR.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):

```text
<type>(<scope>): <imperative summary>
```

- Types: `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`.
- Keep the first line at 72 characters or fewer.
- One commit = one cohesive change.

## Documentation style

- English for documentation, comments, and identifiers.
- One `#` title per file, numbered `##` sections, tables for comparisons, fenced code blocks with a language tag.
- Link a source for every external claim. Mark claims verified locally as **(tested)** and our own numbers as **(proposal)**.

## Security issues

Do not open a public issue for a vulnerability. Follow [`SECURITY.md`](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT license](LICENSE) of this repository.
