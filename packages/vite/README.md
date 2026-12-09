# @factoria-js/vite

Vite integration for `@factoria-js/view`: `@vite(...)` tags and hashed asset serving. No runtime dependencies.

## Set up

```ts
import { http } from '@factoria-js/http'
import { template } from '@factoria-js/template'
import { view } from '@factoria-js/view'
import { vite } from '@factoria-js/vite'

export const plugins = [http(), view(), template(), vite({ devServerUrl: 'http://localhost:5173' })]
```

| Option | Default |
|---|---|
| `publicDir` | `<rootDir>/public` |
| `buildDir` | `build` (URLs start with `/build/`) |
| `devServerUrl` | none |
| `hotFile` | `<publicDir>/hot` |
| `manifest` | `<publicDir>/<buildDir>/.vite/manifest.json` |

## Tags

```html
<head>@vite('resources/app.ts')</head>
```

- **Development** (`app.env === 'local'` and a `devServerUrl`, or a `public/hot` file holding the URL):
  `<script type="module" src="http://localhost:5173/@vite/client">` plus the entry from the dev server.
- **Production**: the Vite 5+ manifest is read. The page gets `<link rel="stylesheet">` for the entry's CSS and its imports' CSS,
  `<script type="module">` for the hashed file and `<link rel="modulepreload">` for imported chunks.
  An entry the manifest does not list is `FCT_E110`.

## Content Security Policy

When the request has a CSP nonce in `ctx.state.cspNonce`, every tag `@vite` prints (development and production) gets `nonce="…"`. Without a nonce the tags are unchanged.

## Subresource integrity

`vite({ integrity: true })` adds `integrity="sha384-…"` and `crossorigin="anonymous"` to the production tags. The hash is computed from the built file, and cached per file for as long as its modification time stays the same. A built file missing on disk is `FCT_E110`. Dev-server tags never get integrity. The option is off by default.

## Serving assets

`GET /build/assets/*` serves `public/build/assets/*` with `Cache-Control: public, max-age=31536000, immutable`
(file names carry a content hash). Paths that leave that folder answer 404.
For other static files, put a reverse proxy or CDN in front, or serve `public/` yourself.

## Asset version

`@factoria-js/inertia` uses a hash of the manifest as its asset version, so clients reload after a deploy.
It is empty in development.

```ts
import { createVite } from '@factoria-js/vite'

const assets = createVite({ local: false, devServerUrl: undefined, hotFile: 'public/hot', manifestFile: 'public/build/.vite/manifest.json', base: '/build/' })

export const tags = (): Promise<string> => assets.tags(['resources/app.ts'])
```
