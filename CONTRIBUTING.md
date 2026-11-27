# Contributing

Thanks for helping with factoria. The packages are in `packages/`; the architecture is in [`docs/design/`](docs/design/README.md) and the decisions in [`docs/adr/`](docs/adr/README.md).

## Before you start

1. Read [`docs/design/`](docs/design/README.md). It is the source of truth for architecture.
2. For a design change, edit the matching file in `docs/design/` first, then implement it. For a significant decision, add an ADR in [`docs/adr/`](docs/adr/README.md) (copy [`template.md`](docs/adr/template.md)).

## Requirements

- Node.js 26 LTS (≥ 26.13.0). Older versions are refused by `devEngines` in `package.json`.
- pnpm 12. Node 26 no longer bundles Corepack, so install it with `npm i -g pnpm@12`.

## Workflow

1. Create a branch from `main`.
2. Make the smallest change that solves one problem.
3. Run `pnpm typecheck`, `pnpm lint` and `pnpm test`. `FCT_REQUIRE_DOCKER=1 pnpm test` also runs the database engine suites; [`.env.example`](.env.example) lists every switch the suites read.
4. Changed the starter kit? Regenerate [`examples/api`](examples/api) (the command is at the top of `scripts/examples.test.ts`).
5. Add a changeset (`pnpm changeset`) for anything users would notice.
6. Open a pull request and fill in its template.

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
