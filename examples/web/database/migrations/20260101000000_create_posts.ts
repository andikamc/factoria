import { defineMigration } from '@factoria-js/database'

// Written by `fct make:migration create_posts --diff` from app/models/post.ts. After you change the model,
// run that command again: it writes the next migration from the difference. Apply with `fct migrate`.
export default defineMigration({
  up({ schema }) {
    schema.createTable("posts", (t) => {
      t.increments("id")
      t.string("title", 120)
      t.string("slug", 140).unique()
      t.text("body")
      t.timestamptz("published_at").nullable()
      t.timestamptz("created_at")
      t.timestamptz("updated_at")
    })
  },
  down({ schema }) {
    schema.dropTable("posts")
  },
})
