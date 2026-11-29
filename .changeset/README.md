# Changesets

Every change that users can see gets a changeset (design §15):

```sh
pnpm changeset          # pick the packages and the bump, write the summary
pnpm changeset version  # release manager: bump versions and write per-package CHANGELOG.md
```

Every `@factoria-js/*` package shares one version ([ADR 0017](../docs/adr/0017-lockstep-package-versions.md)): `config.json` puts them all in one `fixed` group, so a release moves every package to the same version. A changeset still lists the packages a change touches, so each package's CHANGELOG says what changed in it.

Publishing is not `changeset publish`: a push to `main` that changes anything under `packages/` runs `.github/workflows/release.yml`, which tests, builds and publishes every package whose version GitHub Packages does not have yet, then tags it. See [the release guide](../docs/how-to/release.md).
