# @factoria-js/media

Files attached to ORM models in named collections, with conversions and URLs. The model follows [Spatie's Media Library](https://spatie.be/docs/laravel-medialibrary).

## Install

```sh
pnpm add @factoria-js/media
```

`@factoria-js/core`, `@factoria-js/orm`, `@factoria-js/storage` and `@factoria-js/database` are peer dependencies.

## Usage

Describe the collections of a model, create its table, then attach files to an instance.

<!-- no-test -->
```ts
import { media, mediaMigration } from '@factoria-js/media'
import type { MediaConfig } from '@factoria-js/media'

const config: MediaConfig = {
  model: 'Post',
  disk,
  diskName: 'public',
  db,
  collections: {
    images: {
      accept: ['image/png', 'image/jpeg', 'image/webp'],
      maxSize: 5 * 1024 * 1024,
      conversions: {
        thumb: async ({ path }) => makeThumbnail(path),
      },
    },
    documents: { singleFile: true, accept: ['application/pdf'] },
  },
}

const post = media(42, config)
const cover = await post.addFromUpload(upload, { collection: 'images' })

console.log(post.url(cover, 'thumb'))
```

`disk`, `db`, `upload` and `makeThumbnail` come from your application: a storage disk from `@factoria-js/storage`, a database from `@factoria-js/database`, a stored upload from your upload handler, and a conversion function of your own.

Run `mediaMigration` once to create the `media` table (or set `table` in the config to use another name). `DEFAULT_MEDIA_TABLE` is `media`.

### Conversions

No image library is bundled. A conversion is a callback you supply: it receives the original's local path and MIME type, writes a derived file, and returns its path and MIME type. Throwing from a conversion gives `FCT_E163`, and the original is kept.

Conversions run right after the file is stored. Set `queue` on a collection to run them in a background job instead; the queue must run the job later (`@factoria-js/queue` fits this shape). For image work, use [sharp](https://sharp.pixelplumbing.com/) or `@factoria-js/image-optimizer` inside the callback. This package does not depend on either; see ADR 0018.

## API

`media(modelId, config)` returns a `MediaApi` for one model instance:

- `addFromPath(path, options?)` and `addFromUpload(upload, options?)` store a file and return its `Media` row. Options are `collection` (default `default`), `name` and `properties`.
- `get(collection?)` returns the items of a collection in order. `first(collection?)` returns the first one or `undefined`.
- `url(media, conversion?)` returns the public URL of the original or of a named conversion.
- `temporaryUrl(media, seconds, conversion?)` returns a URL that expires.
- `reorder(collection, ids)` sets the order of a collection. Ids not listed keep their place after the listed ones.
- `delete(media)` and `clear(collection?)` remove rows, disk objects and conversions.

A collection's `singleFile` option keeps only the newest file. `accept` and `maxSize` are checked before anything is stored and give `FCT_E104` when refused. An undefined collection gives `FCT_E163`.

## Security

- Storage keys are built by the package from the model name, the model id, a UUID and a slugged file name. They never come from the client's path, so an uploaded name cannot escape its folder.
- `addFromPath` reads a path you pass in. Only pass paths your code chose; never pass a path a user typed.
- Visibility follows the disk configuration. Use `temporaryUrl` for files that should not be public.
- The MIME type of `addFromPath` comes from the file extension and the bytes are not inspected. Check the contents yourself when the file comes from a user.
