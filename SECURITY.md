# Security policy

## Supported versions

The first release is 1.0.0. Support follows the policy in [`docs/design/15-releases-and-compatibility.md`](docs/design/15-releases-and-compatibility.md) and:

| Version | Bug fixes | Security fixes |
|---|---|---|
| Latest major | 18 months after release | 2 years after release |
| Older majors | No | No |
| Unreleased (`main`) | Best effort | Best effort |

## Reporting a vulnerability

Do **not** open a public issue, pull request, or discussion for a security problem.

1. Email **security@factoria.id** with the subject `[security] factoria: <short summary>`. Do not open a public issue: the packages are publicly downloadable, so a report in the open discloses the problem to everyone who can install them.
2. Include:
   - the affected package and version, or commit hash;
   - steps to reproduce, or a proof of concept;
   - the impact you expect (data exposed, privilege gained, service stopped).
3. If the report contains credentials or customer data, say so in the first line and send only what is needed to reproduce. You can also report privately through GitHub's "Report a vulnerability" on the repository.

## What to expect

| Step | Target | What happens |
|---|---|---|
| Acknowledgement | Within 3 business days | A reply from security@factoria.id confirms the report was received and names the person handling it |
| Initial assessment | Within 7 business days | Severity (CVSS 4.0), affected versions, and whether a workaround exists |
| Fix or mitigation plan | Shared with you before public disclosure | A patch release for every supported version; the fix is reviewed like any other change ([`CONTRIBUTING.md`](CONTRIBUTING.md)) |
| Disclosure | After the fix is released | A security advisory and a release note naming the `FCT_*` codes or APIs affected |

Please give us a reasonable time to release a fix before disclosing it. Reporters are credited in the release notes unless they ask not to be.

## Handling a report (maintainer checklist)

1. Reply from security@factoria.id within 3 business days. Track the report privately in a GitHub security advisory draft, never in a public issue.
2. Reproduce it, then rate the severity. Find every supported version it affects.
3. Fix it on a private branch, with a regression test. Run the full CI by hand (Actions → CI → Run workflow), which also runs the `engines-*` and `coverage` jobs.
4. Release patch versions with a changeset (`pnpm changeset`, `patch`). Then publish the advisory and credit the reporter.
5. When the fix changes behaviour, write the change in the release notes. The same applies when the fix deprecates an API (`FCT_DEP###`).

## Supply chain

- **Workspace policy.** Dependencies are installed with the supply-chain settings in `pnpm-workspace.yaml`: `trustPolicy: no-downgrade`, a one-day `minimumReleaseAge`, `strictDepBuilds`, and `blockExoticSubdeps`.
- **CI checks.** Every CI run checks licences (no GPL, AGPL, LGPL or unknown licences) and writes a CycloneDX SBOM.
- **New dependencies.** A new runtime dependency needs maintainer review. The framework packages currently have none.
