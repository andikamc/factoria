# @factoria-js/console

## 1.3.0

### Patch Changes

- Updated dependencies [19cb233]
- Updated dependencies [19cb233]
  - @factoria-js/http@1.3.0
  - @factoria-js/compiler@1.3.0
  - @factoria-js/core@1.3.0
  - @factoria-js/support@1.3.0

## 1.2.0

### Patch Changes

- Updated dependencies
  - @factoria-js/core@1.2.0
  - @factoria-js/compiler@1.2.0
  - @factoria-js/http@1.2.0
  - @factoria-js/support@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies
  - @factoria-js/core@1.1.0
  - @factoria-js/http@1.1.0

## 1.0.2

### Patch Changes

- Updated dependencies
  - @factoria-js/http@1.0.2
  - @factoria-js/core@1.0.2

## 1.0.1

### Patch Changes

- Republish so the shipped artifacts match the repository. The 1.0.0 tarballs were built before the registry moved: `fct new` wrote `@factoria-js:registry=https://registry.npmjs.org/`, where 7 of the 11 packages a generated app depends on were never published, and four package READMEs plus the bundled offline guides still claimed the internal-use licence and a token-free npmjs install. The source was corrected in place, so the assets changed while the version did not and the release workflow, which publishes only versions a registry does not have yet, had nothing to publish. This patch moves every package to 1.0.1 and publishes it.
- @factoria-js/core@1.0.1
  - @factoria-js/http@1.0.1

## 1.0.0

### Major Changes

- First release as part of Factoria 1.0.0. Factoria console: the fct CLI, defineCommand, inspection commands, fct check.
