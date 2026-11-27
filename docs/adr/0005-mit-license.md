# 0005. MIT license

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

Factoria is the owner's own framework and the foundation of the Factoria product. It should be usable, forkable and auditable without a separate agreement, and its third-party dependencies must not restrict that.

## Decision

We will license the Software under the [MIT license](../../LICENSE), copyright Andika Muhammad Cahya. Every `package.json` declares `"license": "MIT"`, and every package ships the same `LICENSE` file.

## Consequences

- Anyone may use, modify and redistribute the packages, provided the copyright notice is kept.
- Dependencies with copyleft licenses must still be detected in CI (`scripts/license-check.ts`), so the packages stay usable under MIT.
- Trademark and the product built on the framework are not covered by the license; only the code is.
