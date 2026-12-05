# @factoria-js/pdf

Renders HTML or an allow-listed URL to PDF with an installed headless Chromium or Chrome, driven over
`--remote-debugging-pipe`. No npm dependency and no shell.

```ts
import { resolveExecutable } from '@factoria-js/pdf'

// Throws FCT_E144 when no browser is installed; a deployment sets executablePath or CHROME_PATH.
const find = () => resolveExecutable()
void find
```

```ts
import { renderPdf } from '@factoria-js/pdf'

const jobs = async (): Promise<void> => {
  const pdf = await renderPdf({ html: '<h1>Invoice 42</h1>' })
  const saved = await renderPdf({ html: '<p>Saved</p>' }, { outputPath: '/tmp/out.pdf' })
  void pdf
  void saved
}
void jobs
```

`paper` is `'A4'` (default), `'Letter'`, or `{ width, height }` in inches. `margin` is in inches (default 0.4),
`printBackground` defaults to `true`, and `timeoutMs` to `30 000`. `outputPath` also writes the file.

The security switches matter. HTML never reaches the command line: it is written to a temporary file and loaded from
`file://`. The network is blocked unless `allowNetwork: true`, so a template cannot phone home. A URL source
*requires* `allowedHosts`, and only those hosts are resolvable, which is what keeps this from being a server-side
request forgery primitive. The temporary file and the browser profile are removed on every path, including a timeout.

Every failure is `FCT_E144` with the original error as `cause`.
