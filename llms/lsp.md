# @factoria-js/lsp

- **Version**: `1.1.0`
- **Directory**: `packages/lsp`
- **Description**: Factoria template language server: completion, hover, diagnostics and go-to-file for .tpl.html

## README

# @factoria-js/lsp

A language server for `@factoria-js/template` files (`.tpl.html`), with no dependencies. It speaks LSP 3.17 over stdio: `factoria-lsp --stdio`.

| Feature | Behaviour |
|---|---|
| Completion | `<x-` lists components from `resources/views/components`; `@` lists the directives, including `@fragment`, `@renderFragment`, `@formTrap`, `@json` and `@cspNonce` |
| Hover | A component shows its file and the props it reads; a directive shows its syntax |
| Diagnostics | The real template compiler runs on every change; its `FCT_E109` errors appear on their line. Once the file parses, the view graph check (`verifyViewGraph`) runs against the other views and components on disk: a missing `@layout`, a circular `@layout`, a missing literal `@include` and an unknown `@renderFragment` are errors. An unknown `<x-name>` is a warning |
| Go to definition | `<x-card>`, `@include('…')` and `@layout('…')` open the file |

## VS Code

`packages/lsp/vscode` is a thin extension built on `vscode-languageclient`. It starts `node_modules/.bin/factoria-lsp` of the workspace for `.tpl.html` files; the `factoria.lsp.command` setting points it elsewhere. Package it with `npx @vscode/vsce package` in that folder.

## Other editors

Any LSP client works. Start `factoria-lsp --stdio` with the workspace root as `rootUri`; views are read from `<root>/resources/views`.

## Use it from code

<!-- no-test -->
```ts
import { createTemplateLanguageService } from '@factoria-js/lsp'

const service = createTemplateLanguageService({ viewsDir: 'resources/views' })
const diagnostics = service.diagnose(source, 'resources/views/home.tpl.html')
```

## Public entry point

`packages/lsp/src/index.ts`

```ts
/** Public API of `@factoria-js/lsp`. */
export { createTemplateLanguageService, serveLanguageServer } from './server.ts'
export type { LspOptions } from './server.ts'
```
