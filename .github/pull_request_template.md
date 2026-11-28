## What and why

<!-- One problem per pull request. Link the issue it closes (Closes #123). -->

## Checklist

- [ ] `pnpm typecheck`, `pnpm lint` and `pnpm test` pass locally. CI runs the rest: engines, coverage, budgets.
- [ ] A changeset is added (`pnpm changeset`), or this change is invisible to users.
- [ ] Tests cover the change, and every test that starts a server closes it in `finally`.
- [ ] Docs and examples are updated (they are type-checked and run).
- [ ] **Contracts, plugin API or release policy:** a proposed ADR is linked. This covers any `contracts.ts`, a driver contract, the plugin API, or the release policy ([design §15](../docs/design/15-releases-and-compatibility.md)).
- [ ] No new runtime dependency, or a maintainer approved it.

## Review

<!-- Solo maintainer (ADR 0013): paste the AI review summary here, the findings fixed and the ones accepted with a reason. -->
