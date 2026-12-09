# @factoria-js/pdf

- **Version**: `1.3.0`
- **Directory**: `packages/pdf`
- **Description**: Factoria PDF: renders HTML or a URL to PDF with an installed headless Chromium

## README

# @factoria-js/pdf

Factoria PDF: renders HTML or a URL to PDF with an installed headless Chromium or Chrome.

Chrome is driven over `--remote-debugging-pipe`. The package has no npm dependencies and runs no shell. The DevTools framing (JSON messages each followed by a NUL byte, fd 3 for commands and fd 4 for responses) follows Puppeteer's `PipeTransport` and launcher:

- https://raw.githubusercontent.com/puppeteer/puppeteer/main/packages/puppeteer-core/src/node/PipeTransport.ts
- https://raw.githubusercontent.com/puppeteer/puppeteer/main/packages/browsers/src/launch.ts

## Usage

```ts
import { renderPdf } from '@factoria-js/pdf'

const pdf = await renderPdf({ html: '<h1>Invoice 42</h1>' })
```

```ts
import { renderPdf } from '@factoria-js/pdf'

const pdf = await renderPdf(
  { url: 'https://reports.example.com/monthly' },
  { allowedHosts: ['reports.example.com'], paper: 'Letter', landscape: true },
)
```

```ts
import { renderPdf } from '@factoria-js/pdf'

await renderPdf({ html: '<p>Saved</p>' }, { outputPath: '/tmp/out.pdf' })
```

## Security

- **HTML is never passed on the command line.** It is written to a temporary file and loaded from `file://`.
- **The network is blocked for HTML by default.** Chrome gets `--host-resolver-rules=MAP * ~NOTFOUND`. Set `allowNetwork: true` to let remote images and fonts load.
- **URL input needs an allowlist.** `allowedHosts` is required. Only the listed hosts are resolvable, and the URL host must be on the list. This limits server-side request forgery (SSRF) through `url`. Do not pass user-controlled URLs without an allowlist.
- **Temporary files and the profile are always removed.** The render cleans up in a `finally` block, even after a timeout or crash.
- **`sandbox: false` adds `--no-sandbox`.** Use it only when Chrome must run as root, for example in a container. Chrome's sandbox is otherwise on.

## Options

- `executablePath`: the Chrome or Chromium binary. Defaults to `CHROME_PATH`, then the usual install locations for the platform.
- `paper`: `'A4'` (default), `'Letter'`, or `{ width, height }` in inches.
- `landscape`, `margin` (inches, default `0.4`), `printBackground` (default `true`).
- `headerTemplate` and `footerTemplate`: HTML for Chrome's header and footer.
- `timeoutMs`: time limit for the whole render, default `30000`.
- `outputPath`: also write the PDF to this file.

## Errors

Every failure is a `FactoriaError` with code `FCT_E159` ("PDF rendering failed"). This covers invalid input, a missing browser, a navigation failure, a timeout, and an early browser exit. The original error is kept as `cause`.

## Assumptions and limits

- The pipe framing was taken from Puppeteer's sources above, and the render test confirms it against the installed Chrome. It has not been checked against other Chromium builds.
- Headers and footers use Chrome's `printToPDF` templates. Their layout follows Chrome, not CSS paged media.
- Rendering runs one page per call. There is no browser pool, so each call starts a fresh Chrome process.

## Public entry point

`packages/pdf/src/index.ts`

```ts
/**
 * Factoria PDF: renders HTML or a URL to PDF with an installed headless Chromium or Chrome.
 *
 * Chrome is driven over `--remote-debugging-pipe`, with no npm dependencies and no shell. HTML input
 * is loaded from a temporary file with network access blocked unless `allowNetwork` is set. URL input
 * requires an `allowedHosts` allowlist. Errors are `FactoriaError` with code `FCT_E159`.
 */
export { renderPdf } from './render.ts'
export type { PdfInput, PdfOptions, PdfPaper } from './render.ts'
export { resolveExecutable } from './args.ts'
export type { ResolveExecutableOptions } from './args.ts'
```
