# @factoria-js/media

Files attached to models in named collections, with conversions and URLs.

```ts
import { DEFAULT_MEDIA_TABLE, mediaMigration } from '@factoria-js/media'

const table = DEFAULT_MEDIA_TABLE
const migration = mediaMigration()
void table
void migration
```

`media(modelId, config)` returns the operations for one model instance: `addFromPath`, `addFromUpload`, `get`,
`first`, `url`, `temporaryUrl`, `reorder`, `delete` and `clear`.

```ts
import { media } from '@factoria-js/media'
import type { MediaConfig } from '@factoria-js/media'

export function attach(config: MediaConfig): void {
  const instance = media(42, config)
  void instance
}
```

A collection carries `accept` (MIME types), `maxSize` (bytes), `singleFile`, and `conversions` — each conversion a
callback the application supplies, because this package bundles no image library.

The storage key is built here from the model name, the model id, a fresh UUID and a slugged file name, so an
uploaded name with `../` in it cannot leave its folder. `accept` and `maxSize` are checked before anything is
stored (`FCT_E145`), an undefined collection is `FCT_E146`, and a conversion that throws is `FCT_E147` while the
original is kept.

`addFromPath` reads a path *your code* chose. Never pass a path a user typed, and check the bytes yourself when the
file came from a user: the MIME type is taken from the extension.
