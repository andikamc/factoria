# @factoria-js/ignition

- **Version**: `1.3.0`
- **Directory**: `packages/ignition`
- **Description**: Factoria Ignition error page: spatie/ignition's UI for development errors

## README

# @factoria-js/ignition

The [Ignition](https://flareapp.io/ignition) error page for Factoria. In development it replaces the built-in debug page of `@factoria-js/http` with spatie/ignition's UI:

- a stack trace explorer that shows source code for each frame, with vendor frames you can collapse
- the `FCT_E*` explanation and fix, shown as a solution card
- context sections for the request, headers, route, environment, and the Problem Details sent to API clients
- links that open the failing line in your editor
- a light, dark, or auto theme

It is for development only. When `app.debug` is false the plugin registers nothing, so production keeps Problem Details.

## 1. Install

```bash
pnpm add @factoria-js/ignition
```

Installing it does not turn it on. Register the plugin next to `http()`:

```ts
// factoria.config.ts
import { defineConfig } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { ignition } from '@factoria-js/ignition'

export default defineConfig({
  plugins: [http(), ignition()],
})
```

To load it only in some environments, use a plugin entry with `env`:

```ts
import { defineConfig } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { ignition } from '@factoria-js/ignition'

export default defineConfig({
  plugins: [http(), { plugin: ignition({ editor: 'cursor', theme: 'dark' }), env: ['local'] }],
})
```

`http()` must be registered too. Without it the app fails to start with `FCT_E020` (`[@factoria-js/ignition] requires plugin "@factoria-js/http"`).

## 2. When the page is shown

The Ignition page replaces a response only when all of these are true:

| Condition | Otherwise |
|---|---|
| `app.debug` is true (by default `APP_DEBUG`, then any environment other than `production`) | The plugin registers no hooks at all |
| The request failed with an error (the `http:error` hook fired for it) | The response passes through unchanged |
| The status is 5xx | 4xx responses stay Problem Details |
| The client's `Accept` header starts with `text/html` (a browser navigation) | API clients get Problem Details |
| The response is still HTML (`content-type: text/html`), as the kernel's debug page is | A filter that ran earlier turned it into something else (JSON, a redirect); it is left alone |

The response has status 5xx, `content-type: text/html; charset=utf-8`, `cache-control: no-store`, and its own `Content-Security-Policy` (see [Security](#5-security)).

The test below runs in CI:

```ts
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { http } from '@factoria-js/http'
import type { Router } from '@factoria-js/http'
import { ignition } from '@factoria-js/ignition'
import { createTestApp } from '@factoria-js/testing'

const routes = (router: Router) => {
  router.get('/boom', () => {
    throw new Error('database is down')
  })
}

test('a browser gets the Ignition page, an API client gets Problem Details', async () => {
  await using app = await createTestApp({ debug: true, plugins: [http(), ignition()], routes } as never)

  const page = await app.http.get('/boom', { headers: { accept: 'text/html' } })
  page.assertStatus(500).assertHeader('content-type', /^text\/html/)
  assert.ok(page.text.includes('window.ignite(window.data)'))

  ;(await app.http.get('/boom', { headers: { accept: 'application/json' } })).assertProblem(500, 'FCT_E049')
})
```

## 3. What the page shows

The plugin maps a Factoria error to the data Ignition reads (`window.data`, spatie's `IgniteData` shape):

| Ignition section | Filled from |
|---|---|
| Header: exception class | `error.name`, plus the code: `FactoriaError (FCT_E109)` |
| Header: message | `error.message` |
| Header: runtime and version | `Node.js` with `process.version`, and the Factoria plugin API version |
| Solution card | `ERROR_CODES[code]`: the title, description, fix, and the `fct explain` command. Shown only for known `FCT_E*` codes |
| Stack | The V8 stack, up to 40 frames. Each frame shows 10 lines of source on each side; longer lines are cut at 300 characters. Frames outside `node_modules` and `node:` internals are application frames |
| Stack, first frame | For a template error (`FCT_E109` with `meta.file` and `meta.line`), the `.tpl.html` file and line, placed above the compiled module |
| App → Routing | Route name, `METHOD /pattern` as the controller, route parameters |
| Request | URL, method, client IP, user agent, query string, and a ready-to-copy `curl` command |
| Request → Headers | Every request header, with secrets redacted |
| Request → Cookies | Cookie names only; every value is `[redacted]` |
| Context → Versions | `app_env`, `app_debug`, Node version, platform, Factoria API version |
| Custom → Factoria | Error code, status, request ID, PID, working directory |
| Custom → Caused by | The `error.cause` chain, up to 5 levels (shown only when there is one) |
| Custom → Problem Details | The exact Problem Details object an API client would get |

The request body, session, logs, queries, dumps, and frame arguments are not collected, so those sections stay empty.

## 4. Options

`ignition(options?: IgnitionOptions)`

| Option | Type | Default | Meaning |
|---|---|---|---|
| `editor` | `string` | `'vscode'` | Key in `editorOptions` used for "open in editor" links. Use one of the keys below, or one you add |
| `theme` | `'light' \| 'dark' \| 'auto'` | `'auto'` | Page theme. `auto` follows the OS setting |
| `editorOptions` | `Record<string, EditorOption>` | `DEFAULT_EDITORS` | Editors to add or replace, merged over `DEFAULT_EDITORS` |
| `hosts` | `string[]` | `[]` | Host names besides loopback that may see the page, for a LAN IP or dev domain. Exact names; `.dev.test` matches `dev.test` and its subdomains |

### DNS rebinding

A malicious page can make your browser resolve its own name (`attacker.test`) to `127.0.0.1` and then read this page, since the browser treats it as same-origin. So the page is shown only when the request's `Host` is loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) or listed in `hosts`. For any other Host the response is the normal Problem Details, with no source or environment data. To open the app by a LAN IP or dev domain, list it:

```ts
import { http } from '@factoria-js/http'
import { ignition } from '@factoria-js/ignition'

export const plugins = [http(), ignition({ hosts: ['192.168.1.10', '.dev.test'] })]
```

Built-in editor keys (`DEFAULT_EDITORS`):

| Key | URL |
|---|---|
| `clipboard` | Copies `%path:%line` to the clipboard |
| `vscode` | `vscode://file/%path:%line` |
| `vscode-insiders` | `vscode-insiders://file/%path:%line` |
| `cursor` | `cursor://file/%path:%line` |
| `windsurf` | `windsurf://file/%path:%line` |
| `zed` | `zed://file/%path:%line` |
| `webstorm` | `webstorm://open?file=%path&line=%line` |
| `idea` | `idea://open?file=%path&line=%line` |
| `sublime` | `subl://open?url=file://%path&line=%line` |
| `nova` | `nova://open?path=%path&line=%line` |

To add an editor:

```ts
import { ignition } from '@factoria-js/ignition'

ignition({
  editor: 'fleet',
  editorOptions: { fleet: { label: 'Fleet', url: 'fleet://open?file=%path&line=%line' } },
})
```

You can switch the editor and theme from the page's settings menu, but only for that page view. The "Save settings" button saves nothing, because the page has no settings endpoint. Set them in the options instead.

## 5. Security

- **Development only.** When `app.debug` is false the plugin's `boot` returns before it registers any hook. `fct check --deploy` already fails when debug is on in production.
- **Redaction.** Header values for `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, and any header whose name contains `token`, `secret`, or `api-key` become `[redacted]`. Cookie values are never sent to the page; only their names are.
- **No network.** The Flare share button is off and there is no settings endpoint, so the page makes no requests.
- **Content Security Policy.** Each response gets a new random nonce:

  ```
  default-src 'none'; script-src 'nonce-…'; style-src 'unsafe-inline'; img-src data:; font-src data:;
  connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'
  ```

  Only the page's own four inline scripts run. They hold the theme check, the data, the Ignition bundle, and the boot call.
- **Escaping.** The data is embedded with `scriptJson()`, which escapes `<`, `>`, `&`, U+2028, and U+2029, so an error message cannot close the script tag or inject HTML. The title and `<noscript>` text are HTML-escaped.
- **Source code on screen.** The page shows source lines from your files, as the built-in page does. Never expose a debug app to the internet.

## 6. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Plain text instead of the page (only the `<noscript>` line) | Something replaced the page's CSP, so the browser blocked its scripts. This is usually an `http:response` filter in the app that sets `Content-Security-Policy` on every response. Skip 5xx `text/html` responses that already carry a CSP |
| The built-in page appears instead of Ignition | Debug is off, the plugin is not in `plugins`, or the request's `Accept` header does not start with `text/html` |
| JSON in the browser | The status is 4xx (only 5xx get the page), or the request was a `fetch` with `Accept: application/json` |
| "Open in editor" does nothing | The `editor` key is not in `editorOptions`, or the editor does not handle its URL scheme. Pick another editor in the settings menu to check |
| An app's own error page appears instead | An app filter that renders HTML errors ran first. Filters run in registration order: a filter registered before `ignition()` sees the kernel's page; one registered after sees the Ignition page |
| `FCT_E020` at start | `http()` is missing from `plugins` |

## 7. API reference

Value exports from `@factoria-js/ignition`:

| Export | Signature | Purpose |
|---|---|---|
| `ignition` | `(options?: IgnitionOptions) => Plugin` | The plugin. Register it in `plugins` |
| `DEFAULT_EDITORS` | `Readonly<Record<string, EditorOption>>` | The built-in editor list in [Options](#4-options) |
| `buildIgniteData` | `(error, problem, ctx, environment, config) => Record<string, unknown>` | Builds the `window.data` object for one error |
| `renderIgnitionPage` | `(data, nonce, title, theme) => string` | Builds the full HTML page, with `nonce` on every inline script |
| `ignitionCsp` | `(nonce: string) => string` | The CSP that goes with a page rendered with `nonce` |
| `scriptJson` | `(value: unknown) => string` | `JSON.stringify` that is safe inside an inline `<script>` |
| `isSecretHeader` | `(name: string) => boolean` | Whether a header's value is redacted |

Type exports: `IgnitionOptions`, `EditorOption`, `ReportEnvironment`.

### `ignition(options?)`

Returns the `@factoria-js/ignition` plugin. It requires `@factoria-js/http`. At `boot`, if `app.debug` is true, it registers:

- `http:error` (listener): remembers the error for the request.
- `http:response` (filter): replaces the response with the Ignition page when the conditions in [When the page is shown](#2-when-the-page-is-shown) hold. Otherwise it returns the response unchanged.

### `EditorOption`

| Field | Type | Meaning |
|---|---|---|
| `label` | `string` | Name shown in the settings menu |
| `url` | `string` | Link template; `%path` and `%line` are replaced with the absolute file path and line |
| `clipboard` | `boolean` (optional) | Copy `url` to the clipboard instead of opening it |

### `buildIgniteData(error, problem, ctx, environment, config)`

| Parameter | Type | Meaning |
|---|---|---|
| `error` | `unknown` | The thrown value. Any value works: non-`Error` values are shown with `typeof` as the class |
| `problem` | `ProblemDetails` | The Problem Details for the error, from `toProblemDetails(error, { requestId, debug: true })` |
| `ctx` | `HttpContext` | The request. Gives the URL, method, headers, route, client IP, and request ID |
| `environment` | `ReportEnvironment` | App facts for the Context section |
| `config` | `{ editor, theme, editorOptions }` | The page config (the resolved plugin options) |

It returns `{ report, shareableReport, config, solutions, updateConfigEndpoint: null }`. It reads source files from disk for the code snippets, and skips files it cannot read. When the stack is empty it adds one placeholder frame, because the page needs at least one.

### `ReportEnvironment`

| Field | Type | Source in the plugin |
|---|---|---|
| `env` | `string` | `app.env` |
| `debug` | `boolean` | `app.debug` |
| `rootDir` | `string` | `app.rootDir`; Ignition shows frame paths relative to it |
| `apiVersion` | `string` | `app.apiVersion` |

### `renderIgnitionPage(data, nonce, title, theme)`

Returns a complete HTML document. It inlines the Ignition CSS and JS and embeds `data` with `scriptJson()`. `title` is HTML-escaped and cut to 200 characters. `theme` sets the `<html>` class (`light`, `dark`, or `auto`). The vendored assets are read from disk on the first call and kept in memory.

Send it with `ignitionCsp(nonce)` and the same nonce, or the browser blocks its scripts:

```ts
import { randomBytes } from 'node:crypto'
import { ignitionCsp, renderIgnitionPage } from '@factoria-js/ignition'

export function page(data: Record<string, unknown>): Response {
  const nonce = randomBytes(16).toString('base64')
  return new Response(renderIgnitionPage(data, nonce, '500 Error: boom', 'auto'), {
    status: 500,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': ignitionCsp(nonce) },
  })
}
```

### `scriptJson(value)`

Like `JSON.stringify`, but `<`, `>`, `&`, U+2028, and U+2029 are written as `\uXXXX` escapes. The result parses back to the same value, and it cannot end or comment out the `<script>` it sits in.

### `isSecretHeader(name)`

Case-insensitive. True for `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, and for names that contain `token`, `secret`, or `api-key`.

### Exports added to `@factoria-js/http` for error-page plugins

| Export | Signature | Purpose |
|---|---|---|
| `parseStack` | `(stack: string \| undefined) => StackFrame[]` | Parses V8 stack lines with string operations only, so a crafted message cannot cause regex backtracking |
| `prefersHtml` | `(accept: string \| null) => boolean` | True when the first media type in `Accept` is `text/html` |
| `StackFrame` (type) | `{ fn, file, line, column, external }` | `external` is true for `node_modules` and `node:` frames |

## 8. Credits and updates

The UI is spatie/ignition's compiled build (`resources/compiled/ignition.js` and `ignition.css`, commit `fb31ffa`), MIT licensed. See `assets/LICENSE-spatie-ignition.md`. One change is made at load time: the runtime badge reads "Node.js" instead of "PHP".

To update the build, download both files from a newer spatie/ignition commit into `assets/`. Then check that the bundle still defines `window.ignite`, that it contains no `</script`, and that the badge replacement in `src/plugin.ts` still matches (the page shows "PHP" again if it does not). Run this package's tests and open the page in a browser.

## Public entry point

`packages/ignition/src/index.ts`

```ts
/** Public API of `@factoria-js/ignition`. */
// Type-only and erased on emit: makes @factoria-js/http's hook augmentations reachable when this package builds alone.
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export { DEFAULT_EDITORS, ignition, ignitionCsp, renderIgnitionPage, scriptJson } from './plugin.ts'
export type { EditorOption, IgnitionOptions } from './plugin.ts'
export { buildIgniteData, isSecretHeader } from './report.ts'
export type { ReportEnvironment } from './report.ts'
```
