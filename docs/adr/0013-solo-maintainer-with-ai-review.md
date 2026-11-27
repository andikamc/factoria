# 0013. One maintainer, with AI agents as the second reviewer

- **Status:** Accepted
- **Date:** 2026-11-04

## Context

Good review practice asks for `CODEOWNERS` with an owner for the file itself, a required review, and a second maintainer. The owner maintains the framework himself, helped by AI agents.

The same decision settles the security mailbox: security reports go to **security@factoria.id**.

On GitHub an author cannot approve their own pull request. A rule that requires one approving review would therefore block a single maintainer from merging anything.

## Decision

- **`.github/CODEOWNERS`** names the maintainer (`@andikamc`) for every path, in GitHub's syntax (gitignore-style patterns, last match wins). It names the file itself too. The contracts, `packages/core`, the conformance suites, release and supply-chain files, workflows, `SECURITY.md` and `LICENSE` each get their own line, so a review is always requested on them. `scripts/codeowners-check.ts` checks in CI that every tracked file has an owner.
- **The second review comes from an AI agent.** Before a pull request is merged, an AI reviewer reads the diff and the CI output and reports findings. The review is read-only: the agent changes nothing. The PR template has a section where the summary goes, with each finding marked fixed or accepted with a reason. The maintainer stays accountable for the merge.
- **Branch protection on `main`** (GitHub ruleset on `andikamc/factoria`):
  - pull requests are required;
  - every CI job must pass;
  - code-owner review is required, with the maintainer allowed to bypass, so he can merge his own pull request once CI is green;
  - force pushes and deletion are blocked.
- **Contract changes stay ADR-first.** That covers driver contracts, the plugin API, and the release policy (§15). The ADR is reviewed by the AI reviewer before it is accepted.
- **The second maintainer remains an open slot.** When someone joins, add them to every `CODEOWNERS` line, starting with the file's own line, then turn the bypass off.

## Consequences

- Every path is owned, every change goes through review, and the review is recorded in the pull request. The "second maintainer" is an AI reviewer rather than a person, and this ADR records that.
- One person remains a single point of failure for releases and security reports.
