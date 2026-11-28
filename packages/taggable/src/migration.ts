import type { Migration, SchemaBuilder } from '@factoria-js/database/contracts'

/** The two tables of `@factoria-js/taggable`. */
export const TAG_TABLES = Object.freeze({
  /** Tags: `id`, `name`, `slug`, `type` (nullable), `names` (JSON, nullable), `sort_order`, `created_at`; unique on (`slug`, `type`). */
  tags: 'tags',
  /** Which subject carries which tag: `tag_id`, `taggable_type`, `taggable_id`; unique on all three. */
  taggables: 'taggables',
})

const T = TAG_TABLES

function define(schema: SchemaBuilder): void {
  schema
    .createTable(T.tags, (t) => {
      t.increments('id')
      t.string('name', 100)
      t.string('slug', 191)
      t.string('type', 64).nullable()
      t.json('names').nullable()
      t.integer('sort_order').default(0)
      t.timestamptz('created_at')
    })
    .createIndex(T.tags, ['slug', 'type'], { unique: true, name: `${T.tags}_slug_type` })
    .createTable(T.taggables, (t) => {
      t.integer('tag_id').references(T.tags, 'id', 'cascade')
      t.string('taggable_type', 64)
      t.string('taggable_id', 191)
    })
    .createIndex(T.taggables, ['tag_id', 'taggable_type', 'taggable_id'], { unique: true, name: `${T.taggables}_triple` })
    .createIndex(T.taggables, ['taggable_type', 'taggable_id'], { name: `${T.taggables}_subject` })
}

/** A migration that creates the `tags` and `taggables` tables: `export default tagsMigration()`. */
export function tagsMigration(): Migration {
  return Object.freeze({
    kind: 'migration' as const,
    up: ({ schema }: { readonly schema: SchemaBuilder }) => {
      define(schema)
    },
    down: ({ schema }: { readonly schema: SchemaBuilder }) => {
      schema.dropTable(T.taggables).dropTable(T.tags)
    },
  })
}
