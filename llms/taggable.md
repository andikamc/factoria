# @factoria-js/taggable

- **Version**: `1.0.0`
- **Directory**: `packages/taggable`
- **Description**: Factoria taggable: polymorphic, typed, slugged tags with optional translated names over the query builder (inspired by spatie/laravel-tags)

## README

# @factoria-js/taggable

Tags for anything: a post, a product, a user. A tag has a name, a slug made from it, an optional type (`topic`, `colour`) and optional names per locale. Subjects are plain `{ type, id }` pairs, so no model class is needed, and the tags live in two tables next to your own.

No dependencies besides `@factoria-js/core` and `@factoria-js/database`.

## Set up

Create the tables with a migration, in `database/migrations/0003_tags.ts`:

```ts
import { tagsMigration } from '@factoria-js/taggable'

export default tagsMigration()
```

Add the plugin after `database()`. It binds the service as `tags`:

```ts
import { database, defineDatabaseConfig, sqlite } from '@factoria-js/database'
import { taggable } from '@factoria-js/taggable'

export const plugins = [database(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: 'app.sqlite' }) } })), taggable()]
```

Without the plugin, build the service over any connection: `createTags(() => db)`.

## Use

```ts
import type { TagService } from '@factoria-js/taggable'

export async function demo(tags: TagService) {
  const post = { type: 'post', id: 7 }

  // Names are created when they do not exist; attaching twice changes nothing.
  await tags.attach(post, ['Node.js', 'Databases'])
  await tags.attach(post, ['red', 'blue'], { type: 'colour' })

  // Replaces only the colour tags; the others stay.
  await tags.sync(post, ['blue', 'green'], { type: 'colour' })

  await tags.tagsOf(post) // every tag, by sort_order then name
  await tags.tagsOf(post, { type: 'colour' }) // one type; { type: null } is the untyped ones

  // Ids (as text) of the subjects of one type.
  await tags.withAnyTags('post', ['Node.js', 'Rust']) // at least one
  await tags.withAllTags('post', ['Node.js', 'Databases']) // all of them
  await tags.withoutTags('post', ['Rust']) // none (tagged subjects only)

  await tags.popular({ type: 'colour', limit: 5 }) // [{ ...tag, count }]

  const [tag] = await tags.findOrCreate(['Databases'])
  if (tag !== undefined) {
    await tags.rename(tag, 'SQL') // new name, new slug
    await tags.translate(tag, 'id', 'Basis data')
    await tags.reorder(null, [tag.id]) // this untyped tag first
    await tags.delete(tag) // also removes it from every subject
  }
}
```

### Slugs

The slug is the name lowercased, decomposed (NFKD), stripped of accents, with every run of other characters turned into one `-` and the dashes trimmed: `Crème Brûlée!` becomes `creme-brulee`. Slugs are unique per type, so a name whose slug already exists in the type is the same tag: `findOrCreate('creme brulee')` returns the tag created as `Crème Brûlée`. The same name in another type is another tag. `slugify(name)` is exported.

### Names per locale

```ts
import { nameOf } from '@factoria-js/taggable'
import type { Tag } from '@factoria-js/taggable'

export const label = (tag: Tag, locale: string): string => nameOf(tag, locale) // "Kucing" for id, "Cat" for fr
```

Names are stored as JSON, `{ "id": "Kucing", "en": "Cat" }`. Locales are written as in `@factoria-js/i18n` (`en`, `id`, `pt-BR`). `nameOf(tag, 'pt-BR')` tries `pt-BR`, then `pt`, then falls back to `tag.name`. Give them when creating (`findOrCreate({ name: 'Cat', names: { id: 'Kucing' } })`) or with `translate`.

### Queries

`withAnyTags` and `withAllTags` take names or tag objects. Names are looked up in `options.type` (untyped by default); a tag object keeps its own type. A name that does not exist matches nothing, so `withAllTags` with one is empty.

## Service

| Method | Returns | Notes |
| --- | --- | --- |
| `findOrCreate(name \| draft \| tag, { type? })` | `Tag` | A list gives a list in the same order, without repeats. |
| `attach(subject, tags, { type? })` | `Tag[]` | Creates what is missing; idempotent. |
| `detach(subject, tags, { type? })` | `number` | How many were removed. |
| `sync(subject, tags, { type? })` | `Tag[]` | Replaces the tags of that type only (untyped without `type`). One transaction. |
| `tagsOf(subject, { type? })` | `Tag[]` | `type: null` is the untyped tags. |
| `withAnyTags(subjectType, tags, { type? })` | `string[]` | Subject ids with at least one tag. |
| `withAllTags(subjectType, tags, { type? })` | `string[]` | Subject ids with every tag. |
| `withoutTags(subjectType, tags, { type? })` | `string[]` | Subject ids with none of them; subjects without any tag are not known. |
| `popular({ type?, limit? })` | `PopularTag[]` | Most used first, then by name. `limit` 1 to 1000, default 10. |
| `rename(tag, name)` | `Tag` | FCT_E083 when the new slug is taken in the type. |
| `translate(tag, locale, name)` | `Tag` | Sets one locale name. |
| `delete(tag)` | `boolean` | Removes the pivot rows too. |
| `reorder(type, orderedIds)` | `void` | Listed tags first, the rest keep their order. |

Ids are returned in natural order (`2` before `10`).

## Options

| Where | Option | Default | Meaning |
| --- | --- | --- | --- |
| calls that take tags | `type` | none | The type names are looked up and created in. |
| `tagsOf`, `popular` | `type` | every type | A type, or `null` for untyped tags only. |
| `popular` | `limit` | `10` | How many tags, 1 to 1000. |
| `taggable()` | none | | The plugin takes no options. |

## Tables

`tags(id, name, slug, type, names, sort_order, created_at)` is unique on (`slug`, `type`). `taggables(tag_id, taggable_type, taggable_id)` is unique on all three and indexed on (`taggable_type`, `taggable_id`); the tag id cascades on delete. `TAG_TABLES` holds the names.

## Errors

- Bad input (a name of 0 or more than 100 characters, a name without a letter or digit, a bad type, locale, limit or subject) is `FCT_E042`.
- A tag id that does not exist is `FCT_E073`.
- A rename onto a slug the type already has is `FCT_E083`.

## Notes

- The query builder has no `HAVING`, so `withAllTags` (`GROUP BY` with `HAVING COUNT(DISTINCT tag_id) = n`) and `popular` use `rawQuery`. Identifiers are quoted by the dialect and every value is a bound parameter. The other queries use the builder.
- SQL treats `NULL` as different from `NULL`, so the unique index cannot stop two untyped tags with one slug. The service handles a concurrent create itself: the lowest id wins and the other row is removed. A rename racing a create of the same untyped slug is not covered.
- Deleting a tag removes its pivot rows in the same transaction, so it does not rely on the engine enforcing foreign keys (SQLite does not, by default).

## Credit

The idea and the shape of this package are inspired by [spatie/laravel-tags](https://github.com/spatie/laravel-tags) by [Spatie](https://spatie.be), the tagging package for Laravel (MIT licence). `@factoria-js/taggable` is a separate implementation written for Factoria: no code was copied.

## Public entry point

`packages/taggable/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/taggable`: tags for any `{ type, id }` subject, stored in the database. Inspired by
 * spatie/laravel-tags (https://github.com/spatie/laravel-tags).
 */
// Type-only and erased on emit: the module augmentation of `@factoria-js/database` (the `'db'` container binding) must
// be reachable when this package is built on its own (see @factoria-js/access's index).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/database'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { TAG_TABLES, tagsMigration } from './migration.ts'
export { taggable } from './plugin.ts'
export { createTags, nameOf } from './service.ts'
export { slugify } from './validate.ts'
```
