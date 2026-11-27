## What and why

<!-- One problem per pull request. Link the requirement: FR-…, NFR-…, or the issue. -->

## Checklist

- [ ] `pnpm typecheck`, `pnpm lint` and `pnpm test` pass locally. CI runs the rest: engines, coverage, budgets.
- [ ] A changeset is added (`pnpm changeset`), or this change is invisible to users.
- [ ] Tests cover the change, and every test that starts a server closes it in `finally`.
- [ ] Docs and examples are updated (they are type-checked and run).
- [ ] **Contracts, plugin API or §15:** a proposed ADR is linked. This covers any `contracts.ts`, a driver contract, the plugin API, or the release policy (delivery-plan §4).
- [ ] No new runtime dependency, or a maintainer approved it.

## Review

<!-- Solo maintainer (ADR 0013): paste the AI review summary here, the findings fixed and the ones accepted with a reason. -->
