import { definePlugin } from '@factoria-js/core'
import { createTags } from './service.ts'

const taggablePlugin = definePlugin({
  name: '@factoria-js/taggable',
  register({ container }) {
    container.singleton('tags', () => createTags(() => container.make('db')))
  },
})

/**
 * The `@factoria-js/taggable` plugin: binds `tags` (the tagging service) over the `'db'` binding.
 * Run `tagsMigration()` first. Needs `database()` in the plugins array.
 */
export function taggable() {
  return taggablePlugin()
}
