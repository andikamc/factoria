import { Model, col } from '@factoria-js/orm'

/**
 * A blog post. The columns are the schema: types, defaults and constraints come from here, and
 * `fct make:migration --diff` writes the migration that matches them. Attribute names are camelCase;
 * the table columns are snake_case (`publishedAt` → `published_at`).
 */
export class Post extends Model.define('posts', {
  id: col.increments(),
  title: col.string(120),
  slug: col.string(140).unique(),
  body: col.text(),
  publishedAt: col.timestamp().nullable(),
  createdAt: col.timestamp().autoCreate(),
  updatedAt: col.timestamp().autoUpdate(),
}) {
  /** Only the posts readers may see. Use it as `Post.query().apply(Post.published)`. */
  static published = this.scope((query) => query.whereNotNull('publishedAt'))
}
